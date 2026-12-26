use crate::utils::Utils;
use anyhow::Result;
use log::trace;
use russh::client::{AuthResult, Msg};
use russh::keys::ssh_key::LineEnding;
use russh::keys::ssh_key::private::{Ed25519Keypair, Ed25519PrivateKey};
use russh::keys::*;
use russh::*;
use secrecy::{ExposeSecret, SecretString};
use sp_core::ed25519;
use std::borrow::Cow;
use std::fmt::Display;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::fs::File;
use tokio::io::{AsyncReadExt, AsyncWriteExt, BufReader, BufWriter};
use tokio::sync::Mutex;
use tokio::time::timeout;

type SSHClient = client::Handle<ClientHandler>;

#[derive(Clone)]
#[allow(clippy::upper_case_acronyms)]
pub struct SSH {
    client: Arc<Mutex<SSHClient>>,
    transfer_client: Arc<Mutex<Option<SSHClient>>>,
    pub config: SSHConfig,
}

#[derive(Clone)]
pub struct SSHConfig {
    addrs: (String, u16),
    username: String,
    private_key_openssh: SecretString,
    public_key_openssh: String,
    server_host_key: Arc<Mutex<Option<String>>>,
}

impl SSHConfig {
    pub fn new(
        host: &str,
        port: u16,
        username: String,
        private_key_openssh: SecretString,
        server_host_key: Option<String>,
    ) -> Result<Self> {
        let addrs = (host.to_string(), port);
        let public_key_openssh =
            SSHConfig::get_pubkey_from_privkey(private_key_openssh.expose_secret())?;

        Ok(SSHConfig {
            addrs,
            username: username.to_string(),
            private_key_openssh,
            public_key_openssh,
            server_host_key: Arc::new(Mutex::new(server_host_key)),
        })
    }

    pub fn get_private_key(&self) -> Result<PrivateKey> {
        let private_key = decode_secret_key(self.private_key_openssh.expose_secret(), None)?;
        Ok(private_key)
    }

    pub fn host(&self) -> String {
        format!("{}:{}", self.addrs.0, self.addrs.1)
    }

    pub fn get_pubkey_from_privkey(private_key_openssh: &str) -> Result<String> {
        let private_key = decode_secret_key(private_key_openssh, None)?;
        let public_key = PublicKey::from(&private_key);
        let public_key_openssh = public_key.to_openssh()?;
        Ok(public_key_openssh)
    }
}

impl PartialEq for SSHConfig {
    fn eq(&self, other: &Self) -> bool {
        self.addrs == other.addrs
            && self.username == other.username
            && self.public_key_openssh == other.public_key_openssh
    }
}

impl SSH {
    pub async fn server_host_key(&self) -> Result<String> {
        self.config
            .server_host_key
            .lock()
            .await
            .clone()
            .ok_or_else(|| anyhow::anyhow!("SSH server did not provide a host key"))
    }

    pub async fn connect(config: &SSHConfig, timeout_duration: Duration) -> Result<Self> {
        let client = Self::connect_client(config, timeout_duration).await?;
        let ssh = SSH {
            client: Arc::new(Mutex::new(client)),
            transfer_client: Arc::new(Mutex::new(None)),
            config: config.clone(),
        };
        Ok(ssh)
    }

    async fn connect_client(config: &SSHConfig, timeout_duration: Duration) -> Result<SSHClient> {
        timeout(timeout_duration, Self::authenticate(config))
            .await
            .map_err(|_| anyhow::anyhow!("SSH connection timed out after {timeout_duration:?}"))?
    }

    async fn authenticate(ssh_config: &SSHConfig) -> Result<client::Handle<ClientHandler>> {
        let mut config = client::Config {
            inactivity_timeout: None,
            ..<_>::default()
        };
        config.preferred = Preferred {
            kex: Cow::Borrowed(&[
                kex::CURVE25519,              // "curve25519-sha256"
                kex::CURVE25519_PRE_RFC_8731, // "curve25519-sha256@libssh.org"
            ]),
            ..Preferred::DEFAULT
        };
        let config = Arc::new(config);
        let handler = ClientHandler {
            server_host_key: ssh_config.server_host_key.clone(),
        };

        let mut client = client::connect(config, ssh_config.addrs.clone(), handler).await?;
        let private_key = ssh_config.get_private_key()?;
        let private_key = Arc::new(private_key);
        // use publickey authentication, with or without certificate
        let auth_res = client
            .authenticate_publickey(
                &ssh_config.username,
                PrivateKeyWithHashAlg::new(private_key, None),
            )
            .await?;

        if let AuthResult::Failure {
            remaining_methods,
            partial_success,
        } = auth_res
        {
            anyhow::bail!(
                "Authentication (with publickey) failed for {}: {:?} (partial success: {})",
                ssh_config.username,
                remaining_methods,
                partial_success
            );
        }
        Ok(client)
    }

    async fn reconnect_client(client: &mut SSHClient, config: &SSHConfig) -> Result<()> {
        *client = Self::authenticate(config).await?;
        Ok(())
    }

    async fn get_or_connect_client<'a>(
        client: &'a mut Option<SSHClient>,
        config: &SSHConfig,
        timeout_duration: Duration,
    ) -> Result<&'a mut SSHClient> {
        let needs_connect = match client {
            Some(client) => client.is_closed(),
            None => true,
        };

        if needs_connect {
            *client = Some(Self::connect_client(config, timeout_duration).await?);
        }

        Ok(client
            .as_mut()
            .expect("SSH transfer client should exist after connect"))
    }

    async fn open_channel_on_client(
        client: &mut SSHClient,
        config: &SSHConfig,
    ) -> Result<Channel<Msg>> {
        if let Ok(channel) = client.channel_open_session().await {
            return Ok(channel);
        }

        Self::reconnect_client(client, config).await?;
        Ok(client.channel_open_session().await?)
    }

    async fn run_command_on_client(
        client: &mut SSHClient,
        config: &SSHConfig,
        command: String,
    ) -> Result<(String, u32)> {
        let final_command = command.to_string().replace('\'', "'\\''");
        trace!("Executing ssh command: {final_command}");
        let shell_command = format!("bash -c '{final_command}'");
        let mut channel = Self::open_channel_on_client(client, config).await?;
        channel.exec(true, shell_command).await?;
        channel.eof().await?;

        let mut code = None;
        let mut output = String::new();

        loop {
            // There's an event available on the session channel
            let Some(msg) = channel.wait().await else {
                break;
            };
            match msg {
                // Collect stdout data
                russh::ChannelMsg::Data { ref data } => {
                    output.push_str(&String::from_utf8_lossy(data));
                }
                russh::ChannelMsg::ExtendedData { ref data, ext } => {
                    if ext == 1 {
                        // 1 is stderr
                        output.push_str(&String::from_utf8_lossy(data));
                    }
                }
                // The command has returned an exit code
                russh::ChannelMsg::ExitStatus { exit_status } => {
                    code = Some(exit_status);
                }
                _ => {}
            }
        }
        let _ = channel.close().await;
        let code = code.ok_or_else(|| anyhow::anyhow!("SSHCommandMissingExitStatus"))?;

        Ok((output, code))
    }

    pub async fn run_command(&self, command: impl Display) -> Result<(String, u32)> {
        let mut client = self.client.lock().await;
        Self::run_command_on_client(&mut client, &self.config, command.to_string()).await
    }

    pub async fn upload_file(
        &self,
        contents: &[u8],
        remote_path: &str,
        timeout_duration: Duration,
    ) -> Result<()> {
        let contents = contents.to_vec();
        let remote_path = remote_path.to_string();
        let transfer_client = self.transfer_client.clone();
        let config = self.config.clone();
        tauri::async_runtime::spawn_blocking(move || -> Result<()> {
            tauri::async_runtime::block_on(async move {
                let transfer = async {
                    let mut client = transfer_client.lock().await;
                    let client =
                        Self::get_or_connect_client(&mut client, &config, Duration::from_secs(10))
                            .await?;
                    Self::upload_file_on_client(client, &config, &contents, &remote_path).await
                };
                run_transfer_with_timeout(&transfer_client, timeout_duration, transfer).await
            })
        })
        .await
        .map_err(|e| anyhow::anyhow!("SSH worker thread failed: {e}"))?
    }

    async fn upload_file_on_client(
        client: &mut SSHClient,
        config: &SSHConfig,
        contents: &[u8],
        remote_path: &str,
    ) -> Result<()> {
        let escaped_remote = shell_escape_remote_path(remote_path);
        let channel = Self::open_channel_on_client(client, config).await?;
        let scp_command = format!(
            "if [ -e {escaped_remote} ] && [ ! -w {escaped_remote} ]; then \
             sudo -n tee -- {escaped_remote} > /dev/null; \
             else cat > {escaped_remote}; fi"
        );
        channel.exec(true, scp_command).await?;

        stream_channel_upload(channel, contents, |_| Ok(())).await
    }

    pub async fn upload_embedded_file(
        &self,
        app: &AppHandle,
        file_name: &str,
        remote_path: &str,
        event_progress_key: String,
        timeout_duration: Duration,
    ) -> Result<()> {
        let path = Utils::get_embedded_path(app, file_name)?;
        self.upload_local_file(app, path, remote_path, event_progress_key, timeout_duration)
            .await
    }

    pub async fn upload_local_file(
        &self,
        app: &AppHandle,
        path: PathBuf,
        remote_path: &str,
        event_progress_key: String,
        timeout_duration: Duration,
    ) -> Result<()> {
        let app = app.clone();
        let remote_path = remote_path.to_string();
        let transfer_client = self.transfer_client.clone();
        let config = self.config.clone();
        tauri::async_runtime::spawn_blocking(move || -> Result<()> {
            tauri::async_runtime::block_on(async move {
                let transfer = async {
                    let mut client = transfer_client.lock().await;
                    let client =
                        Self::get_or_connect_client(&mut client, &config, Duration::from_secs(10))
                            .await?;
                    Self::upload_local_file_on_client(
                        client,
                        &config,
                        &app,
                        &path,
                        &remote_path,
                        &event_progress_key,
                    )
                    .await
                };
                run_transfer_with_timeout(&transfer_client, timeout_duration, transfer).await
            })
        })
        .await
        .map_err(|e| anyhow::anyhow!("SSH worker thread failed: {e}"))?
    }

    async fn upload_local_file_on_client(
        client: &mut SSHClient,
        config: &SSHConfig,
        app: &AppHandle,
        path: &Path,
        remote_path: &str,
        event_progress_key: &str,
    ) -> Result<()> {
        let file = File::open(&path).await?;

        let escaped_remote = shell_escape_remote_path(remote_path);
        // ensure old file is removed
        let _ =
            Self::run_command_on_client(client, config, format!("rm -f {escaped_remote}")).await;

        let channel = Self::open_channel_on_client(client, config).await?;
        channel
            .exec(true, format!("cat > {escaped_remote}"))
            .await?;

        let file_size = file.metadata().await?.len();
        let mut last_percent = -1;
        stream_channel_upload(channel, BufReader::new(file), |total| {
            if file_size > 0 {
                let percent = ((total.saturating_mul(100)) / file_size) as i32;
                if percent != last_percent {
                    last_percent = percent;
                    trace!("Uploading {}: {percent}%", path.display());
                    app.emit(event_progress_key, percent)?;
                }
            }
            Ok(())
        })
        .await?;

        if last_percent < 100 {
            app.emit(event_progress_key, 100)?;
        }
        Ok(())
    }

    pub async fn download_remote_file(
        &self,
        app: &AppHandle,
        remote_path: &str,
        local_download_path: &str,
        event_progress_key: String,
    ) -> Result<()> {
        let app = app.clone();
        let remote_path = remote_path.to_string();
        let local_download_path = local_download_path.to_string();
        let transfer_client = self.transfer_client.clone();
        let config = self.config.clone();
        let timeout_duration = Duration::from_secs(10);
        tauri::async_runtime::spawn_blocking(move || -> Result<()> {
            tauri::async_runtime::block_on(async move {
                let mut client = transfer_client.lock().await;
                let client =
                    Self::get_or_connect_client(&mut client, &config, timeout_duration).await?;
                Self::download_remote_file_on_client(
                    client,
                    &config,
                    &app,
                    &remote_path,
                    &local_download_path,
                    &event_progress_key,
                )
                .await
            })
        })
        .await
        .map_err(|e| anyhow::anyhow!("SSH worker thread failed: {e}"))?
    }

    async fn download_remote_file_on_client(
        client: &mut SSHClient,
        config: &SSHConfig,
        app: &AppHandle,
        remote_path: &str,
        local_download_path: &str,
        event_progress_key: &str,
    ) -> Result<()> {
        let escaped_remote = shell_escape_remote_path(remote_path);

        // Best-effort: get remote file size for progress (may fail; then size=0)
        let mut remote_size: u64 = 0;
        if let Ok((out, _code)) =
            Self::run_command_on_client(client, config, format!("stat -c %s {escaped_remote}"))
                .await
            && let Ok(sz) = out.trim().parse::<u64>()
        {
            remote_size = sz;
        }

        // Ensure local directory exists and create/truncate the file
        if let Some(parent) = Path::new(local_download_path).parent() {
            tokio::fs::create_dir_all(parent).await.ok();
        }
        let file = File::create(local_download_path).await?;
        let mut writer = BufWriter::new(file);

        // Open a channel and stream the remote file via `cat`
        let mut channel = Self::open_channel_on_client(client, config).await?;
        channel.exec(true, format!("cat {escaped_remote}")).await?;
        {
            let mut reader = channel.make_reader();

            // Stream copy with progress
            let mut buf = [0u8; 64 * 1024]; // 64KB buffer
            let mut total: u64 = 0;
            let mut last_percent: i32 = -1;
            loop {
                let n = reader.read(&mut buf).await?;
                if n == 0 {
                    break;
                }
                writer.write_all(&buf[..n]).await?;
                total += n as u64;

                if remote_size > 0 {
                    let percent = ((total.saturating_mul(100)) / remote_size) as i32;
                    if percent != last_percent {
                        last_percent = percent;
                        app.emit(event_progress_key, percent)?;
                    }
                }
            }
            writer.flush().await?;
        }
        channel.eof().await?;
        while channel.wait().await.is_some() {}

        // If size was unknown, emit 100% at the end so the UI completes
        app.emit(event_progress_key, 100)?;
        Ok(())
    }

    async fn disconnect_client(client: &mut SSHClient, host: &str) {
        if client.is_closed() {
            return;
        }

        log::info!("Closing existing SSH connection to {host}");
        let _ = client
            .disconnect(Disconnect::ByApplication, "", "English")
            .await
            .map_err(|e| {
                let msg = e.to_string();
                let is_benign = matches!(e, russh::Error::SendError)
                    || msg.contains("Channel send error")
                    || msg.contains("send error")
                    || msg.contains("connection closed");

                if !is_benign {
                    log::error!("Error closing existing SSH connection: {e:#}");
                }
            });
    }

    pub async fn close(&self) {
        let host = self.config.host();

        if let Ok(mut handle) = self.client.try_lock() {
            Self::disconnect_client(&mut handle, &host).await;
        }

        if let Ok(mut handle) = self.transfer_client.try_lock() {
            if let Some(client) = handle.as_mut() {
                Self::disconnect_client(client, &host).await;
            }
            *handle = None;
        }
    }

    pub fn format_as_openssh(key: ed25519::Pair) -> Result<(String, String)> {
        // Generate a new key pair using Ed25519
        let bytes = key.seed();
        let keypair = Ed25519Keypair::from(Ed25519PrivateKey::from_bytes(&bytes));
        let private_key = PrivateKey::from(keypair);

        // Derive the public key from the private key
        let public_key = PublicKey::from(&private_key);

        // Convert to OpenSSH format
        let public_key_openssh = public_key.to_openssh()?;

        // Convert private key to OpenSSH format
        let private_key_openssh = private_key.to_openssh(LineEnding::LF)?.to_string();

        Ok((private_key_openssh, public_key_openssh))
    }
}

async fn run_transfer_with_timeout<T, F>(
    transfer_client: &Mutex<Option<T>>,
    timeout_duration: Duration,
    transfer: F,
) -> Result<()>
where
    F: Future<Output = Result<()>>,
{
    let result = match timeout(timeout_duration, transfer).await {
        Ok(result) => result,
        Err(_) => Err(anyhow::anyhow!(
            "SSH upload timed out after {timeout_duration:?}"
        )),
    };

    if result.is_err()
        && let Ok(mut client) = transfer_client.try_lock()
    {
        *client = None;
    }

    result
}

async fn stream_channel_upload<R, P>(
    channel: Channel<Msg>,
    mut reader: R,
    mut on_progress: P,
) -> Result<()>
where
    R: tokio::io::AsyncRead + Unpin,
    P: FnMut(u64) -> Result<()>,
{
    let (mut channel_reader, channel_writer) = channel.split();
    let write = async {
        let mut writer = channel_writer.make_writer();
        let mut buffer = [0u8; 64 * 1024];
        let mut total = 0u64;

        loop {
            let count = reader.read(&mut buffer).await?;
            if count == 0 {
                break;
            }

            writer.write_all(&buffer[..count]).await?;
            total += count as u64;
            on_progress(total)?;
        }

        writer.shutdown().await?;
        Ok(()) as Result<()>
    };
    let drain = async {
        let mut exit_status = None;
        let mut remote_error = String::new();
        while let Some(message) = channel_reader.wait().await {
            match message {
                ChannelMsg::ExtendedData { data, ext: 1 } => {
                    remote_error.push_str(&String::from_utf8_lossy(&data));
                }
                ChannelMsg::ExitStatus {
                    exit_status: status,
                } => exit_status = Some(status),
                ChannelMsg::WindowAdjusted { new_size } => {
                    trace!("SSH upload window adjusted to {new_size} bytes");
                }
                _ => {}
            }
        }
        Ok((exit_status, remote_error)) as Result<(Option<u32>, String)>
    };

    tokio::pin!(write, drain);
    let (exit_status, remote_error) = tokio::select! {
        biased;
        result = &mut write => {
            result?;
            drain.await?
        },
        result = &mut drain => {
            let (exit_status, remote_error) = result?;
            anyhow::bail!(
                "SSH upload command closed before the file was sent (status: {exit_status:?}, error: {remote_error})"
            );
        },
    };
    if exit_status.is_some_and(|status| status != 0) {
        anyhow::bail!("SSH upload command failed with status {exit_status:?}: {remote_error}");
    }
    Ok(())
}

fn shell_escape_remote_path(remote_path: &str) -> String {
    let escape = |value: &str| value.replace('\'', "'\\''");

    if let Some(stripped) = remote_path.strip_prefix('~') {
        if stripped.is_empty() {
            return "~".to_string();
        }

        if let Some((user, rest)) = stripped.split_once('/') {
            let prefix = format!("~{user}/");
            return if rest.is_empty() {
                prefix.trim_end_matches('/').to_string()
            } else {
                format!("{prefix}'{}'", escape(rest))
            };
        }
    }

    format!("'{}'", escape(remote_path))
}

struct ClientHandler {
    server_host_key: Arc<Mutex<Option<String>>>,
}

impl client::Handler for ClientHandler {
    type Error = anyhow::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let presented_key = server_public_key.public_key().to_openssh()?;
        let mut saved_key = self.server_host_key.lock().await;
        if let Some(expected_key) = saved_key.as_ref() {
            anyhow::ensure!(
                expected_key == &presented_key,
                "This server's SSH identity has changed. Connection blocked. If you rebuilt or replaced the server, reset its identity in Troubleshooting > Server Diagnostics."
            );
        } else {
            *saved_key = Some(presented_key);
        }
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::{SSH, SSHConfig, run_transfer_with_timeout, stream_channel_upload};
    use anyhow::Result;
    use russh::keys::ssh_key::LineEnding;
    use russh::server::{self, Auth, Msg, Session};
    use russh::{Channel, ChannelId};
    use secrecy::SecretString;
    use sp_core::Pair;
    use sp_core::ed25519;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering};
    use std::time::Duration;
    use tokio::net::TcpListener;
    use tokio::sync::Mutex;
    use tokio::time::{sleep, timeout};

    #[tokio::test]
    async fn transfer_timeout_invalidates_client_before_retry() {
        let transfer_client = Mutex::new(Some("stale"));
        let stalled_transfer = async {
            let _client = transfer_client.lock().await;
            sleep(Duration::from_millis(50)).await;
            Ok(())
        };

        let error =
            run_transfer_with_timeout(&transfer_client, Duration::from_millis(1), stalled_transfer)
                .await
                .unwrap_err();

        assert!(error.to_string().contains("SSH upload timed out"));
        assert_eq!(*transfer_client.lock().await, None);

        *transfer_client.lock().await = Some("fresh");
        let retry = async {
            let client = transfer_client.lock().await;
            anyhow::ensure!(*client == Some("fresh"), "retry did not use a fresh client");
            Ok(()) as Result<()>
        };

        run_transfer_with_timeout(&transfer_client, Duration::from_millis(10), retry)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn pins_server_identity_for_reconnects_and_transfers() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server_seed = Arc::new(AtomicU8::new(1));
        let active_seed = server_seed.clone();
        let server_task = tokio::spawn(async move {
            loop {
                let (socket, _) = listener.accept().await.unwrap();
                let config = Arc::new(server::Config {
                    keys: vec![test_private_key([active_seed.load(Ordering::Relaxed); 32])],
                    ..Default::default()
                });
                let handler = UploadServer {
                    received_bytes: Arc::new(AtomicUsize::new(0)),
                };
                let _ = server::run_stream(config, socket, handler).await;
            }
        });
        let private_key = test_private_key([2; 32])
            .to_openssh(LineEnding::LF)
            .unwrap()
            .to_string();
        let config = SSHConfig::new(
            "127.0.0.1",
            port,
            "argon".into(),
            SecretString::from(private_key.clone()),
            None,
        )
        .unwrap();
        let ssh = SSH::connect(&config, Duration::from_secs(2)).await.unwrap();
        let saved_key = ssh.server_host_key().await.unwrap();
        assert_eq!(
            saved_key,
            test_private_key([1; 32]).public_key().to_openssh().unwrap()
        );

        // A new connection constructed from the saved config enforces the same identity.
        let restored = SSHConfig::new(
            "127.0.0.1",
            port,
            "argon".into(),
            SecretString::from(private_key.clone()),
            Some(saved_key.clone()),
        )
        .unwrap();
        SSH::connect(&restored, Duration::from_secs(2))
            .await
            .unwrap()
            .close()
            .await;
        server_seed.store(3, Ordering::Relaxed);
        let error = SSH::connect(&restored, Duration::from_secs(2))
            .await
            .err()
            .unwrap();
        assert!(error.to_string().contains("SSH identity has changed"));
        assert_eq!(ssh.server_host_key().await.unwrap(), saved_key);

        let error = SSH::get_or_connect_client(&mut None, &config, Duration::from_secs(2))
            .await
            .err()
            .unwrap();
        assert!(error.to_string().contains("SSH identity has changed"));
        let error = SSH::reconnect_client(&mut *ssh.client.lock().await, &config)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("SSH identity has changed"));

        // An explicit reset can learn the replacement identity.
        let reset = SSHConfig::new(
            "127.0.0.1",
            port,
            "argon".into(),
            SecretString::from(private_key),
            None,
        )
        .unwrap();
        let replacement = SSH::connect(&reset, Duration::from_secs(2)).await.unwrap();
        assert_eq!(
            replacement.server_host_key().await.unwrap(),
            test_private_key([3; 32]).public_key().to_openssh().unwrap()
        );
        replacement.close().await;
        ssh.close().await;
        server_task.abort();
    }

    #[tokio::test]
    async fn uploads_files_larger_than_the_ssh_channel_window() {
        let received_bytes = Arc::new(AtomicUsize::new(0));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server_key = test_private_key([1; 32]);
        let server_config = Arc::new(server::Config {
            keys: vec![server_key],
            window_size: 32 * 1024,
            maximum_packet_size: 16 * 1024,
            ..Default::default()
        });
        let server = UploadServer {
            received_bytes: received_bytes.clone(),
        };
        let server_task = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            server::run_stream(server_config, socket, server)
                .await
                .unwrap();
        });

        let client_key = test_private_key([2; 32]);
        let client_key_openssh = client_key.to_openssh(LineEnding::LF).unwrap().to_string();
        let client_config = SSHConfig::new(
            "127.0.0.1",
            address.port(),
            "argon".to_string(),
            SecretString::from(client_key_openssh),
            None,
        )
        .unwrap();
        let mut client = SSH::connect_client(&client_config, Duration::from_secs(2))
            .await
            .unwrap();
        let contents = vec![42; 8 * 1024 * 1024];

        let upload = timeout(Duration::from_secs(2), async {
            let channel = SSH::open_channel_on_client(&mut client, &client_config).await?;
            channel.exec(true, "cat > /tmp/server.tar.gz").await?;
            stream_channel_upload(channel, contents.as_slice(), |_| Ok(())).await
        })
        .await;

        assert!(
            upload.is_ok(),
            "large SSH upload deadlocked after filling its channel window"
        );
        upload.unwrap().unwrap();
        assert_eq!(received_bytes.load(Ordering::Relaxed), contents.len());
        server_task.abort();
    }

    fn test_private_key(seed: [u8; 32]) -> russh::keys::PrivateKey {
        let pair = ed25519::Pair::from_seed(&seed);
        let (private_key, _) = SSH::format_as_openssh(pair).unwrap();
        russh::keys::decode_secret_key(&private_key, None).unwrap()
    }

    #[derive(Clone)]
    struct UploadServer {
        received_bytes: Arc<AtomicUsize>,
    }

    impl server::Handler for UploadServer {
        type Error = anyhow::Error;

        async fn auth_publickey(
            &mut self,
            _user: &str,
            _public_key: server::VerifiedPublicKey<'_>,
        ) -> Result<Auth, Self::Error> {
            Ok(Auth::Accept)
        }

        async fn channel_open_session(
            &mut self,
            _channel: Channel<Msg>,
            reply: server::ChannelOpenHandle,
            _session: &mut Session,
        ) -> Result<(), Self::Error> {
            reply.accept().await;
            Ok(())
        }

        async fn exec_request(
            &mut self,
            channel: ChannelId,
            _data: &[u8],
            session: &mut Session,
        ) -> Result<(), Self::Error> {
            session.channel_success(channel)?;
            Ok(())
        }

        async fn data(
            &mut self,
            _channel: ChannelId,
            data: &[u8],
            _session: &mut Session,
        ) -> Result<(), Self::Error> {
            self.received_bytes.fetch_add(data.len(), Ordering::Relaxed);
            Ok(())
        }

        async fn channel_eof(
            &mut self,
            channel: ChannelId,
            session: &mut Session,
        ) -> Result<(), Self::Error> {
            session.exit_status_request(channel, 0)?;
            session.close(channel)?;
            Ok(())
        }
    }
}
