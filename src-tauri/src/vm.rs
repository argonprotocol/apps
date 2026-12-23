use crate::utils::Utils;
use include_dir::{Dir, include_dir};
use std::fs;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::time::Instant;
use tauri::AppHandle;

static VM_FILES: Dir<'_> = include_dir!("$CARGO_MANIFEST_DIR/../local-machine");
static VM_OPERATIONS: Mutex<()> = Mutex::new(());

pub struct Vm {
    pub ssh_port: u16,
}

#[tauri::command]
pub fn is_docker_running(_app: AppHandle) -> bool {
    // check if docker is running first
    let docker_check = Command::new("docker").arg("info").output();
    docker_check.is_ok() && docker_check.unwrap().status.success()
}

#[tauri::command]
pub fn find_available_port(starting_port: u16) -> Result<u16, String> {
    for port in starting_port..u16::MAX {
        if TcpListener::bind(("0.0.0.0", port)).is_ok() {
            return Ok(port);
        }
    }

    Err(format!(
        "No available port found starting at {starting_port}"
    ))
}

#[tauri::command]
pub async fn create_local_vm(
    app: AppHandle,
    env_text: String,
    vm_id: Option<String>,
    certificate_source_vm_id: Option<String>,
) -> Result<u16, String> {
    let vm_path = get_vm_path(&app, vm_id.as_deref())?;
    let work_dir = vm_path.join("app");
    let certificate_source = get_vm_path(&app, certificate_source_vm_id.as_deref())?.join("app");
    let chain_spec_path = Utils::get_server_env_vars(&app.config().identifier)?
        .get("ARGON_CHAIN_SPEC_PATH")
        .map(PathBuf::from);
    let vm = tauri::async_runtime::spawn_blocking(move || {
        // Local replacements reuse the trusted localhost TLS certificate, never account keys.
        if certificate_source != work_dir {
            let certificates = ["gateway/nginx-certs", "config/nginx-certs"]
                .map(|directory| certificate_source.join(directory));
            if let Some(source) = certificates.iter().find(|directory| directory.is_dir()) {
                let destination = work_dir.join("gateway/nginx-certs");
                fs::create_dir_all(&destination).map_err(|e| e.to_string())?;
                for name in ["fullchain.pem", "privkey.pem", "rootCA.pem"] {
                    if source.join(name).is_file() {
                        fs::copy(source.join(name), destination.join(name)).map_err(|e| {
                            format!("Could not copy local gateway certificate: {e}")
                        })?;
                    }
                }
            }
        }
        Vm::create(vm_path, work_dir, env_text, chain_spec_path)
    })
    .await
    .map_err(|e| format!("Local VM creation failed: {e}"))??;
    Ok(vm.ssh_port)
}

#[tauri::command]
pub fn has_local_vm(app: AppHandle, vm_id: Option<String>) -> Result<bool, String> {
    Ok(has_vm_definition(&get_vm_path(&app, vm_id.as_deref())?))
}

#[tauri::command]
pub async fn activate_local_vm(
    app: AppHandle,
    vm_id: Option<String>,
) -> Result<Option<u16>, String> {
    let vm_path = get_vm_path(&app, vm_id.as_deref())?;
    if !has_vm_definition(&vm_path) {
        return Ok(None);
    }
    let work_dir = vm_path.join("app");
    let vm = tauri::async_runtime::spawn_blocking(move || Vm::activate(&vm_path, &work_dir))
        .await
        .map_err(|e| format!("Local VM activation failed: {e}"))??;
    Ok(Some(vm.ssh_port))
}

#[tauri::command]
pub async fn restart_local_vm(app: AppHandle, vm_id: Option<String>) -> Result<u16, String> {
    let vm_path = get_vm_path(&app, vm_id.as_deref())?;
    let vm = tauri::async_runtime::spawn_blocking(move || Vm::restart(&vm_path))
        .await
        .map_err(|e| format!("Local VM restart failed: {e}"))??;
    Ok(vm.ssh_port)
}

#[tauri::command]
pub async fn remove_local_vm(app: AppHandle, vm_id: Option<String>) -> Result<(), String> {
    let vm_path = get_vm_path(&app, vm_id.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || Vm::destroy(&vm_path))
        .await
        .map_err(|e| format!("Local VM removal failed: {e}"))??;
    Ok(())
}

fn get_vm_path(app: &AppHandle, vm_id: Option<&str>) -> Result<PathBuf, String> {
    let mut directory = "virtual-machine".to_string();
    if let Some(id) = vm_id {
        if id.is_empty()
            || id.len() > 64
            || !id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
        {
            return Err("Invalid local VM ID".to_string());
        }
        directory.push('-');
        directory.push_str(id);
    }
    Ok(Utils::get_absolute_config_instance_dir(app).join(directory))
}

fn has_vm_definition(vm_path: &Path) -> bool {
    vm_path.join("docker-compose.yml").is_file()
}

#[cfg(unix)]
fn get_uid_gid() -> (u32, u32) {
    (unsafe { libc::getuid() }, unsafe { libc::getgid() })
}

#[cfg(windows)]
fn get_uid_gid() -> (u32, u32) {
    // Windows has no UID/GID. Return a sentinel
    (1000, 1000)
}

impl Vm {
    pub fn restart(vm_path: &Path) -> Result<Vm, String> {
        let _operation = VM_OPERATIONS.lock().map_err(|e| e.to_string())?;
        Self::run_compose_command(vm_path, &["restart", "--timeout", "120", "vm"])?;
        Self::get_vm(vm_path)
    }

    pub fn activate(vm_path: &Path, work_dir: &Path) -> anyhow::Result<Vm, String> {
        // Native commands survive webview reloads; serialize changes to the same VM and files.
        let _operation = VM_OPERATIONS.lock().map_err(|e| e.to_string())?;
        if !vm_path.exists() {
            return Err(format!("VM path {} does not exist", vm_path.display()));
        }
        Self::start_stopped_services(vm_path)?;
        let server_dir = work_dir.join("server");
        if let Some(compose_dir) = [work_dir, server_dir.as_path()].into_iter().find(|dir| {
            [
                "compose.yaml",
                "compose.yml",
                "docker-compose.yaml",
                "docker-compose.yml",
            ]
            .iter()
            .any(|file_name| dir.join(file_name).exists())
        }) {
            Self::start_stopped_services(compose_dir)?;
        }
        Self::get_vm(vm_path)
    }

    pub fn create(
        vm_path: PathBuf,
        work_dir: PathBuf,
        mut env_text: String,
        chain_spec_path: Option<PathBuf>,
    ) -> anyhow::Result<Vm, String> {
        let _operation = VM_OPERATIONS.lock().map_err(|e| e.to_string())?;

        if let Some(chain_spec_path) = chain_spec_path {
            let chain_spec = fs::read(&chain_spec_path).map_err(|e| {
                format!(
                    "Error reading chain spec {}: {e}",
                    chain_spec_path.display()
                )
            })?;
            let data_dir = work_dir.join("data/argon");
            let installed_spec_path = data_dir.join("chainspec.raw.json");
            if installed_spec_path.exists() {
                let installed_spec = fs::read(&installed_spec_path)
                    .map_err(|e| format!("Error reading installed chain spec: {e}"))?;
                if installed_spec != chain_spec {
                    return Err("Local VM chain spec changed; recreate the local VM before joining a different chain.".to_string());
                }
            } else {
                fs::create_dir_all(&data_dir).map_err(|e| {
                    format!(
                        "Error creating node data directory {}: {e}",
                        data_dir.display()
                    )
                })?;
                fs::write(&installed_spec_path, chain_spec)
                    .map_err(|e| format!("Error installing local VM chain spec: {e}"))?;
            }
        }

        // Retrying creation must preserve app data and the directory already bind-mounted at /app.
        fs::create_dir_all(&vm_path)
            .map_err(|e| format!("Error creating directory {}: {}", vm_path.display(), e))?;

        let env_path = vm_path.join(".env");
        let (uid, gid) = get_uid_gid();
        env_text.push_str(&format!("\nUID={uid}\nGID={gid}\n"));
        fs::write(&env_path, env_text)
            .map_err(|e| format!("Error writing file {}: {}", env_path.display(), e))?;

        for file in VM_FILES.files() {
            let relative_path = file.path();
            let target_path = vm_path.join(relative_path);
            fs::write(&target_path, file.contents())
                .map_err(|e| format!("Error copying file to {}: {}", target_path.display(), e))?;
        }

        fs::create_dir_all(&work_dir)
            .map_err(|e| format!("Error creating directory {}: {}", work_dir.display(), e))?;

        // Older creation attempts temporarily moved certificates out of the VM directory.
        let nginx_certs_dir = work_dir.join("gateway/nginx-certs");
        let tmp_nginx_certs_dir = vm_path.with_file_name("nginx-certs.tmp");
        if tmp_nginx_certs_dir.exists()
            && !nginx_certs_dir.exists()
            && !work_dir.join("config/nginx-certs").exists()
        {
            fs::create_dir_all(nginx_certs_dir.parent().unwrap()).map_err(|e| {
                format!(
                    "Error creating nginx config directory for {}: {}",
                    nginx_certs_dir.display(),
                    e
                )
            })?;
            fs::rename(&tmp_nginx_certs_dir, &nginx_certs_dir).map_err(|e| {
                format!(
                    "Error restoring nginx cert directory {} to {}: {}",
                    tmp_nginx_certs_dir.display(),
                    nginx_certs_dir.display(),
                    e
                )
            })?;
        }

        Self::run_compose_command(&vm_path, &["up", "--build", "-d", "--wait"])?;
        Self::get_vm(&vm_path)
    }

    pub fn get_vm(vm_path: &Path) -> anyhow::Result<Vm, String> {
        if !vm_path.exists() {
            return Err(format!("VM path {} does not exist", vm_path.display()));
        }
        let port_output = Self::run_compose_command(vm_path, &["port", "vm", "22"])?;
        let port = port_output
            .split(':')
            .next_back()
            .ok_or("Failed to parse port")?;
        log::info!("VM SSH port: {port}");
        let vm_port = port.parse::<u16>().map_err(|e| e.to_string())?;
        Ok(Vm { ssh_port: vm_port })
    }

    pub fn destroy(vm_path: &Path) -> anyhow::Result<(), String> {
        let _operation = VM_OPERATIONS.lock().map_err(|e| e.to_string())?;
        log::info!("Removing local VM at {}", vm_path.display());
        if !vm_path.exists() {
            return Ok(());
        }
        let server_path = vm_path.join("app").join("server");
        // An existing installation can retain a different Compose project name.
        if server_path.join("docker-compose.yaml").is_file() && server_path.join(".env").is_file() {
            Self::run_compose_command(&server_path, &["--profile", "*", "down", "--rmi", "local"])?;
        }

        // The default dev project can also contain upstream services; leave those running.
        Self::run_compose_command(vm_path, &["down", "--rmi", "local"])?;
        std::fs::remove_dir_all(vm_path)
            .map_err(|e| format!("Error removing VM directory {}: {}", vm_path.display(), e))?;

        Ok(())
    }

    fn start_stopped_services(compose_dir: &Path) -> Result<(), String> {
        let configured = Self::run_compose_command(compose_dir, &["config", "--services"])?;
        let stopped = Self::run_compose_command(
            compose_dir,
            &["ps", "--all", "--status", "exited", "--services"],
        )?;
        let services: Vec<_> = stopped
            .lines()
            .filter(|service| configured.lines().any(|configured| configured == *service))
            .collect();
        if services.is_empty() {
            return Ok(());
        }

        // Resume existing containers only. Installation owns creation and configuration changes.
        let mut args = vec!["start"];
        args.extend(services);
        Self::run_compose_command(compose_dir, &args)?;
        Ok(())
    }

    fn run_compose_command(vm_path: &Path, args: &[&str]) -> anyhow::Result<String, String> {
        let started = Instant::now();
        log::info!("Starting docker compose {args:?}");
        let mut command = Command::new("docker");
        // Each saved VM's .env owns its Compose project, including when launched from dev CLI.
        command.env_remove("COMPOSE_PROJECT_NAME");
        command.arg("compose");
        if cfg!(debug_assertions) && args.contains(&"--build") {
            command.args(["--progress", "plain"]);
        }
        let output = command
            .args(args)
            .current_dir(vm_path)
            .output()
            .map_err(|e| format!("Failed to run docker compose: {e} at {vm_path:?}. {args:?}"))?;
        log::info!(
            "Finished docker compose {args:?} in {:?}, success={}",
            started.elapsed(),
            output.status.success()
        );

        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        if cfg!(debug_assertions) && args.contains(&"--build") {
            // Build instructions expand SSH_PUBKEY. Keep only phase labels and completion timings.
            for line in stdout.lines().chain(stderr.lines()) {
                if let Some(progress) = compose_build_progress(line) {
                    log::info!("Docker build: {progress}");
                }
            }
        }

        if !output.status.success() {
            return Err(format!("docker compose {args:?} failed: {stderr}"));
        }
        Ok(stdout.trim().to_string())
    }
}

fn compose_build_progress(line: &str) -> Option<&str> {
    let (step, progress) = line.split_once(' ')?;
    let number = step.strip_prefix('#')?;
    if number.is_empty() || !number.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }

    if progress.starts_with('[') {
        return line.find(']').map(|end| &line[..=end]);
    }
    if progress == "CACHED" || progress == "DONE" || progress.starts_with("DONE ") {
        return Some(line);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::{Vm, compose_build_progress, has_vm_definition};
    use std::fs;
    use std::process::Command;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn build_progress_omits_expanded_keys_and_command_output() {
        assert_eq!(
            compose_build_progress(
                "#11 [7/12] RUN echo \"ssh-ed25519 synthetic-test-key\" > /root/.ssh/authorized_keys"
            ),
            Some("#11 [7/12]")
        );
        assert_eq!(
            compose_build_progress("#11 DONE 1.3s"),
            Some("#11 DONE 1.3s")
        );
        assert_eq!(compose_build_progress("#11 CACHED"), Some("#11 CACHED"));
        assert_eq!(
            compose_build_progress("#11 0.3 ssh-ed25519 synthetic-test-key"),
            None
        );
        assert_eq!(
            compose_build_progress("ssh-ed25519 synthetic-test-key"),
            None
        );
    }

    #[test]
    fn gateway_cert_staging_directory_is_not_an_installed_vm() {
        let unique_id = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let test_vm_path = std::env::temp_dir().join(format!(
            "argon-vm-definition-{}-{unique_id}",
            std::process::id()
        ));
        fs::create_dir_all(test_vm_path.join("app/gateway/nginx-certs")).unwrap();

        assert!(!has_vm_definition(&test_vm_path));

        fs::write(test_vm_path.join("docker-compose.yml"), "services: {}").unwrap();
        assert!(has_vm_definition(&test_vm_path));

        fs::remove_dir_all(test_vm_path).unwrap();
    }

    #[test]
    #[ignore = "Requires Docker and the alpine:3.17 image"]
    fn activation_preserves_running_containers_and_only_starts_existing_stopped_services() {
        let unique_id = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let project = format!("argon-vm-activation-{}-{unique_id}", std::process::id());
        let vm_path = std::env::temp_dir().join(&project);
        let work_dir = vm_path.join("app");
        let server_dir = work_dir.join("server");
        fs::create_dir_all(&server_dir).unwrap();
        for dir in [&vm_path, &server_dir] {
            fs::write(
                dir.join(".env"),
                format!("COMPOSE_PROJECT_NAME={project}\n"),
            )
            .unwrap();
        }
        fs::write(
            vm_path.join("docker-compose.yml"),
            "services:\n  vm:\n    image: alpine:3.17\n    command: sleep 600\n    ports: ['127.0.0.1:0:22']\n",
        )
        .unwrap();
        let server_compose = "services:\n  router:\n    image: alpine:3.17\n    command: sleep 600\n  worker:\n    image: alpine:3.17\n    command: sleep 600\n    profiles: [miners]\n";
        fs::write(server_dir.join("compose.yaml"), server_compose).unwrap();

        let result = std::panic::catch_unwind(|| {
            Vm::run_compose_command(&vm_path, &["up", "-d"]).unwrap();
            let vm = std::thread::scope(|scope| {
                let first = scope.spawn(|| Vm::activate(&vm_path, &work_dir));
                let second = scope.spawn(|| Vm::activate(&vm_path, &work_dir));
                let vm = first.join().unwrap().unwrap();
                assert_eq!(second.join().unwrap().unwrap().ssh_port, vm.ssh_port);
                vm
            });
            let vm_id = Vm::run_compose_command(&vm_path, &["ps", "--quiet", "vm"]).unwrap();
            let router_id =
                Vm::run_compose_command(&server_dir, &["ps", "--quiet", "router"]).unwrap();
            assert!(!vm_id.is_empty());
            assert!(router_id.is_empty());
            // Installation, rather than account refresh, creates the application stack.
            Vm::run_compose_command(&server_dir, &["up", "-d"]).unwrap();
            let router_id =
                Vm::run_compose_command(&server_dir, &["ps", "--quiet", "router"]).unwrap();
            assert!(!router_id.is_empty());
            assert!(
                Vm::run_compose_command(&server_dir, &["ps", "--all", "--quiet", "worker"])
                    .unwrap()
                    .is_empty()
            );

            // Reconnecting must not apply installer-owned configuration changes.
            fs::write(
                server_dir.join("compose.yaml"),
                server_compose.replace("sleep 600", "sleep 601"),
            )
            .unwrap();
            std::thread::scope(|scope| {
                let first = scope.spawn(|| Vm::activate(&vm_path, &work_dir));
                let second = scope.spawn(|| Vm::activate(&vm_path, &work_dir));
                assert_eq!(first.join().unwrap().unwrap().ssh_port, vm.ssh_port);
                assert_eq!(second.join().unwrap().unwrap().ssh_port, vm.ssh_port);
            });
            assert_eq!(
                Vm::run_compose_command(&server_dir, &["ps", "--quiet", "router"]).unwrap(),
                router_id
            );

            // A partial shutdown resumes stopped containers without creating newly configured services.
            Vm::run_compose_command(&server_dir, &["stop", "router"]).unwrap();
            fs::write(
                server_dir.join(".env"),
                format!("COMPOSE_PROJECT_NAME={project}\nCOMPOSE_PROFILES=miners\n"),
            )
            .unwrap();
            assert!(Vm::activate(&vm_path, &work_dir).unwrap().ssh_port > 0);
            assert_eq!(
                Vm::run_compose_command(&server_dir, &["ps", "--quiet", "router"]).unwrap(),
                router_id
            );
            assert_eq!(
                Vm::run_compose_command(&vm_path, &["ps", "--quiet", "vm"]).unwrap(),
                vm_id
            );
            assert!(
                Vm::run_compose_command(&server_dir, &["ps", "--all", "--quiet", "worker"])
                    .unwrap()
                    .is_empty()
            );
            Vm::run_compose_command(&vm_path, &["stop", "vm"]).unwrap();
            assert!(Vm::activate(&vm_path, &work_dir).unwrap().ssh_port > 0);
            assert_eq!(
                Vm::run_compose_command(&vm_path, &["ps", "--quiet", "vm"]).unwrap(),
                vm_id
            );
        });

        let cleanup = Vm::run_compose_command(&vm_path, &["down", "--remove-orphans", "--volumes"]);
        fs::remove_dir_all(&vm_path).unwrap();
        cleanup.unwrap();
        if let Err(error) = result {
            std::panic::resume_unwind(error);
        }
    }

    #[test]
    #[ignore = "Requires Docker and builds the local VM image"]
    fn creation_retry_preserves_app_data_until_the_vm_and_its_services_are_deleted() {
        let unique_id = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let project = format!("argon-vm-creation-{}-{unique_id}", std::process::id());
        let vm_path = std::env::temp_dir().join(&project);
        let work_dir = vm_path.join("app");
        let certs_dir = work_dir.join("gateway/nginx-certs");
        fs::create_dir_all(&certs_dir).unwrap();
        fs::write(certs_dir.join("test.pem"), "synthetic certificate").unwrap();
        let env_text = format!("COMPOSE_PROJECT_NAME={project}\nSSH_PUBKEY=synthetic-test-key\n");
        let chain_spec_path = vm_path.with_extension("chainspec.json");
        let chain_spec = r#"{"id":"synthetic-genesis"}"#;
        fs::write(&chain_spec_path, chain_spec).unwrap();

        let result = std::panic::catch_unwind(|| {
            Vm::create(
                vm_path.clone(),
                work_dir.clone(),
                env_text.clone(),
                Some(chain_spec_path.clone()),
            )
            .unwrap();
            fs::write(work_dir.join("account"), "synthetic account").unwrap();
            fs::create_dir_all(work_dir.join("data/argon")).unwrap();
            let bot_state_path = work_dir.join("data/argon/bot-state.json");
            let bot_state = r#"{"oldestFrameIdToSync":42}"#;
            fs::write(&bot_state_path, bot_state).unwrap();
            assert_eq!(
                Vm::run_compose_command(&vm_path, &["exec", "-T", "vm", "cat", "/app/account"])
                    .unwrap(),
                "synthetic account"
            );

            Vm::create(
                vm_path.clone(),
                work_dir.clone(),
                env_text.clone(),
                Some(chain_spec_path.clone()),
            )
            .unwrap();
            assert_eq!(fs::read_to_string(&bot_state_path).unwrap(), bot_state);

            // A retry may arrive from a reloaded webview while the original VM is still running.
            std::thread::scope(|scope| {
                let first = scope.spawn(|| {
                    Vm::create(
                        vm_path.clone(),
                        work_dir.clone(),
                        env_text.clone(),
                        Some(chain_spec_path.clone()),
                    )
                });
                let second = scope.spawn(|| {
                    Vm::create(
                        vm_path.clone(),
                        work_dir.clone(),
                        env_text.clone(),
                        Some(chain_spec_path.clone()),
                    )
                });
                first.join().unwrap().unwrap();
                second.join().unwrap().unwrap();
            });

            let existing_env = fs::read(vm_path.join(".env")).unwrap();
            fs::write(&chain_spec_path, r#"{"id":"different-genesis"}"#).unwrap();
            let changed_chain = Vm::create(
                vm_path.clone(),
                work_dir.clone(),
                "changed config".into(),
                Some(chain_spec_path.clone()),
            );
            assert!(changed_chain.err().unwrap().contains("chain spec changed"));
            assert_eq!(fs::read(vm_path.join(".env")).unwrap(), existing_env);
            assert_eq!(
                fs::read_to_string(work_dir.join("data/argon/chainspec.raw.json")).unwrap(),
                chain_spec
            );

            assert_eq!(fs::read_to_string(&bot_state_path).unwrap(), bot_state);
            assert_eq!(
                fs::read_to_string(certs_dir.join("test.pem")).unwrap(),
                "synthetic certificate"
            );
            assert_eq!(
                Vm::run_compose_command(&vm_path, &["exec", "-T", "vm", "cat", "/app/account"])
                    .unwrap(),
                "synthetic account"
            );
        });

        let server_dir = work_dir.join("server");
        fs::create_dir_all(&server_dir).unwrap();
        let services_project = format!("{project}-services");
        fs::write(
            server_dir.join(".env"),
            format!("COMPOSE_PROJECT_NAME={services_project}\nWORKER_PORT=8080\n"),
        )
        .unwrap();
        fs::write(
            server_dir.join("docker-compose.yaml"),
            format!("services:\n  worker:\n    image: {project}-vm\n    entrypoint: [sleep, '300']\n    expose: ['${{WORKER_PORT:?port missing}}']\n    profiles: [miners]\n"),
        )
        .unwrap();
        Vm::run_compose_command(&server_dir, &["up", "-d", "--wait", "worker"]).unwrap();
        // An interrupted installer can leave the project name but lose values needed for startup.
        fs::write(
            server_dir.join(".env"),
            format!("COMPOSE_PROJECT_NAME={services_project}\n"),
        )
        .unwrap();

        Vm::destroy(&vm_path).unwrap();
        fs::remove_file(chain_spec_path).unwrap();
        assert!(!vm_path.exists());
        let remaining = Command::new("docker")
            .args([
                "ps",
                "-aq",
                "--filter",
                &format!("label=com.docker.compose.project={services_project}"),
            ])
            .output()
            .unwrap();
        assert!(remaining.status.success());
        assert!(
            remaining.stdout.is_empty(),
            "A server service survived deletion"
        );
        if let Err(error) = result {
            std::panic::resume_unwind(error);
        }
    }
}
