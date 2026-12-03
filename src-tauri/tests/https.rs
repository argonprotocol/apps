use rustls::crypto::aws_lc_rs;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject};
use rustls::{NamedGroup, ServerConfig, ServerConnection, StreamOwned};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

// Synthetic localhost credentials with no authority outside these tests.
const CERTIFICATE: &[u8] = include_bytes!("fixtures/tls-localhost-cert.pem.example");
const PRIVATE_KEY: &[u8] = include_bytes!("fixtures/tls-localhost-key.pem.example");

#[tokio::test]
async fn default_http_client_supports_hybrid_tls_without_weakening_certificate_checks() {
    // Match application startup; the plugin also uses Reqwest's default client builder.
    aws_lc_rs::default_provider().install_default().unwrap();

    for (group, trusted, hostname, succeeds) in [
        (NamedGroup::X25519MLKEM768, true, "localhost", true),
        (NamedGroup::X25519, true, "localhost", true),
        (NamedGroup::X25519MLKEM768, false, "localhost", false),
        (NamedGroup::X25519MLKEM768, true, "127.0.0.1", false),
    ] {
        let (port, server) = serve_once(group);
        let mut client = reqwest::ClientBuilder::new()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .tls_built_in_root_certs(false);
        if trusted {
            client =
                client.add_root_certificate(reqwest::Certificate::from_pem(CERTIFICATE).unwrap());
        }

        let result = client
            .build()
            .unwrap()
            .get(format!("https://{hostname}:{port}/"))
            .send()
            .await;

        if succeeds {
            assert_eq!(result.unwrap().text().await.unwrap(), "ok");
            let (negotiated, request_received) = server.join().unwrap();
            assert_eq!(negotiated, Some(group));
            assert!(request_received);
        } else {
            let error = result.unwrap_err();
            assert!(error.is_connect());
            assert!(format!("{error:?}").to_lowercase().contains("certificate"));
            let (_, request_received) = server.join().unwrap();
            assert!(
                !request_received,
                "Certificate rejection must precede HTTP data"
            );
        }
    }
}

fn serve_once(group: NamedGroup) -> (u16, thread::JoinHandle<(Option<NamedGroup>, bool)>) {
    let mut provider = aws_lc_rs::default_provider();
    provider
        .kx_groups
        .retain(|candidate| candidate.name() == group);
    let config = ServerConfig::builder_with_provider(Arc::new(provider))
        .with_protocol_versions(&[&rustls::version::TLS13])
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![CertificateDer::from_pem_slice(CERTIFICATE).unwrap()],
            PrivateKeyDer::from_pem_slice(PRIVATE_KEY).unwrap(),
        )
        .unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();

    let server = thread::spawn(move || {
        let (socket, _) = listener.accept().unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        socket
            .set_write_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let connection = ServerConnection::new(Arc::new(config)).unwrap();
        let mut stream = StreamOwned::new(connection, socket);
        let mut request = [0; 4096];
        let request_received = stream.read(&mut request).is_ok_and(|count| count > 0);
        let negotiated = stream
            .conn
            .negotiated_key_exchange_group()
            .map(|group| group.name());
        if request_received {
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                .unwrap();
            stream.conn.send_close_notify();
            stream.flush().unwrap();
        }
        (negotiated, request_received)
    });

    (port, server)
}
