use std::io;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use futures_util::StreamExt;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpStream, UnixListener, UnixStream};
use tokio::task::{JoinHandle, JoinSet};
use url::Url;

use super::{EgressPolicy, EgressUpstream, audit_denied};
use duya_protocol::{KernelError, KernelErrorCode};

const MAX_CONNECTIONS: usize = 24;
const MAX_HEADER_BYTES: usize = 16 * 1024;
const HEADER_TIMEOUT: Duration = Duration::from_secs(8);
const CONNECTION_TIMEOUT: Duration = Duration::from_secs(120);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// The listener and all connection tasks are scoped to one execution.
pub struct EgressProxy {
    socket_path: PathBuf,
    task: JoinHandle<()>,
}

impl EgressProxy {
    pub fn start(
        socket_path: &Path,
        hosts: &[String],
        actor_id: &str,
        call_id: &str,
        token: [u8; 64],
    ) -> Result<Self, KernelError> {
        Self::start_with_upstream(socket_path, hosts, actor_id, call_id, token, None)
    }

    pub fn start_with_upstream(
        socket_path: &Path,
        hosts: &[String],
        actor_id: &str,
        call_id: &str,
        token: [u8; 64],
        upstream: Option<&EgressUpstream>,
    ) -> Result<Self, KernelError> {
        if hosts.is_empty() {
            return Err(KernelError::new(
                KernelErrorCode::InvalidArgument,
                "Outbound proxy needs a nonempty hostname allowlist",
            ));
        }
        let parent = socket_path.parent().ok_or_else(|| {
            KernelError::new(
                KernelErrorCode::InvalidArgument,
                "Missing proxy socket directory",
            )
        })?;
        let metadata = std::fs::symlink_metadata(parent).map_err(start_failed)?;
        if !metadata.is_dir() || metadata.permissions().mode() & 0o077 != 0 {
            return Err(KernelError::new(
                KernelErrorCode::InvalidArgument,
                "Outbound proxy requires a private socket directory",
            ));
        }
        let listener = UnixListener::bind(socket_path).map_err(start_failed)?;
        if let Err(error) =
            std::fs::set_permissions(socket_path, std::fs::Permissions::from_mode(0o600))
        {
            let _ = std::fs::remove_file(socket_path);
            return Err(start_failed(error));
        }
        let task = tokio::spawn(listen(
            listener,
            hosts.to_vec(),
            actor_id.to_owned(),
            call_id.to_owned(),
            token,
            upstream.cloned(),
        ));
        Ok(Self {
            socket_path: socket_path.to_owned(),
            task,
        })
    }
}

impl Drop for EgressProxy {
    fn drop(&mut self) {
        self.task.abort();
        let _ = std::fs::remove_file(&self.socket_path);
    }
}

fn start_failed(error: io::Error) -> KernelError {
    KernelError::new(
        KernelErrorCode::DriverError,
        format!("Could not open outbound proxy: {error}"),
    )
}

async fn listen(
    listener: UnixListener,
    hosts: Vec<String>,
    actor_id: String,
    call_id: String,
    token: [u8; 64],
    upstream: Option<EgressUpstream>,
) {
    let mut active = JoinSet::new();
    let hosts = std::sync::Arc::new(hosts);
    loop {
        tokio::select! {
            Some(_) = active.join_next(), if !active.is_empty() => (),
            accept = listener.accept(), if active.len() < MAX_CONNECTIONS => {
                let Ok((mut socket, _)) = accept else { return; };
                let hosts = hosts.clone();
                let actor_id = actor_id.clone();
                let call_id = call_id.clone();
                let upstream = upstream.clone();
                active.spawn(async move {
                    let _ = tokio::time::timeout(
                        CONNECTION_TIMEOUT,
                        authenticated_serve(&mut socket, &hosts, &actor_id, &call_id, &token, upstream.as_ref()),
                    ).await;
                });
            }
        }
    }
}

async fn authenticated_serve(
    socket: &mut UnixStream,
    hosts: &[String],
    actor_id: &str,
    call_id: &str,
    token: &[u8; 64],
    upstream: Option<&EgressUpstream>,
) -> io::Result<()> {
    let mut received = [0; 64];
    let matches = matches!(
        tokio::time::timeout(HEADER_TIMEOUT, socket.read_exact(&mut received)).await,
        Ok(Ok(_))
    ) && received
        .iter()
        .zip(token)
        .fold(0, |diff, (a, b)| diff | (a ^ b))
        == 0;
    if !matches {
        audit_denied(actor_id, call_id, "", "unauthenticated broker connection");
        return reply(socket, "403 Forbidden", "Invalid broker credentials").await;
    }
    serve(socket, hosts, actor_id, call_id, upstream).await
}

struct Request {
    url: Url,
    method: reqwest::Method,
    headers: HeaderMap,
    trailing: Vec<u8>,
}

async fn request(socket: &mut UnixStream) -> Result<Request, &'static str> {
    let mut input = Vec::new();
    let body_start = loop {
        if let Some(end) = input.windows(4).position(|w| w == b"\r\n\r\n") {
            break end + 4;
        }
        if input.len() == MAX_HEADER_BYTES {
            return Err("Request headers exceed the proxy limit");
        }
        let mut chunk = [0; 1024];
        let limit = chunk.len().min(MAX_HEADER_BYTES - input.len());
        let n = socket
            .read(&mut chunk[..limit])
            .await
            .map_err(|_| "Could not read proxy request")?;
        if n == 0 {
            return Err("Incomplete request headers");
        }
        input.extend_from_slice(&chunk[..n]);
    };
    let trailing = input.split_off(body_start);
    let head =
        std::str::from_utf8(&input[..body_start - 4]).map_err(|_| "Invalid request headers")?;
    let mut lines = head.split("\r\n");
    let mut parts = lines.next().unwrap_or_default().split(' ');
    let (Some(method), Some(target), Some("HTTP/1.0" | "HTTP/1.1"), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err("Invalid proxy request line");
    };
    let method = match method {
        "CONNECT" => reqwest::Method::CONNECT,
        "GET" => reqwest::Method::GET,
        "HEAD" => reqwest::Method::HEAD,
        _ => return Err("Only GET, HEAD and HTTPS CONNECT are supported"),
    };
    let url = if method == reqwest::Method::CONNECT {
        if target
            .bytes()
            .any(|b| matches!(b, b'/' | b'\\' | b'?' | b'#' | b'@' | b'%'))
            || !target.ends_with(":443")
        {
            return Err("CONNECT requires a hostname and port 443");
        }
        Url::parse(&format!("https://{target}")).map_err(|_| "Invalid CONNECT destination")?
    } else {
        if !trailing.is_empty() || !target.starts_with("http://") || target.contains('\\') {
            return Err("GET and HEAD require an absolute HTTP URL without a request body");
        }
        let url = Url::parse(target).map_err(|_| "Invalid HTTP destination")?;
        if url.port_or_known_default() != Some(80) || url.fragment().is_some() {
            return Err("HTTP proxy requires port 80 and forbids fragments");
        }
        url
    };

    let mut headers = HeaderMap::new();
    let mut seen_host = false;
    let mut seen_length = false;
    for line in lines {
        let (key, val) = line.split_once(':').ok_or("Invalid proxy header")?;
        let key = HeaderName::from_bytes(key.as_bytes()).map_err(|_| "Invalid proxy header")?;
        let val = val.trim_matches([' ', '\t']);
        match key.as_str() {
            "host" => {
                if seen_host {
                    return Err("Duplicate Host header");
                }
                seen_host = true;
                let host = url.host_str().ok_or("Missing destination host")?;
                let port = url
                    .port_or_known_default()
                    .ok_or("Missing destination port")?;
                if !val.eq_ignore_ascii_case(host)
                    && !val.eq_ignore_ascii_case(&format!("{host}:{port}"))
                {
                    return Err("Host header differs from the proxy destination");
                }
            }
            "content-length" => {
                if seen_length || val != "0" {
                    return Err("Proxy request bodies are not supported");
                }
                seen_length = true;
            }
            "transfer-encoding" | "upgrade" | "expect" => return Err("Unsupported proxy framing"),
            // Forward only headers needed to fetch artifacts; never relay proxy credentials.
            "accept" | "accept-encoding" | "user-agent" | "range" | "if-modified-since"
            | "if-none-match" => {
                headers.append(
                    key,
                    HeaderValue::from_str(val).map_err(|_| "Invalid proxy header")?,
                );
            }
            _ => {}
        }
    }
    Ok(Request {
        url,
        method,
        headers,
        trailing,
    })
}

async fn serve(
    socket: &mut UnixStream,
    hosts: &[String],
    actor_id: &str,
    call_id: &str,
    upstream: Option<&EgressUpstream>,
) -> io::Result<()> {
    let mut request = match tokio::time::timeout(HEADER_TIMEOUT, request(socket)).await {
        Ok(Ok(request)) => request,
        Ok(Err(message)) => return reply(socket, "400 Bad Request", message).await,
        Err(_) => return reply(socket, "408 Request Timeout", "Proxy header timeout").await,
    };
    let policy = EgressPolicy::proxy(hosts);
    if let Err(error) = policy.authorize(&request.url) {
        audit_denied(
            actor_id,
            call_id,
            request.url.host_str().unwrap_or_default(),
            &error.message,
        );
        return reply(socket, "403 Forbidden", &error.message).await;
    }
    // Canonicalize the exact authority used on the next hop. In upstream mode the
    // explicitly trusted proxy resolves this name; Fake-IP never enters the direct route.
    let hostname = request
        .url
        .host_str()
        .unwrap_or_default()
        .trim_end_matches('.')
        .to_owned();
    if request.url.set_host(Some(&hostname)).is_err() {
        return reply(socket, "400 Bad Request", "Invalid destination").await;
    }

    let addresses = if upstream.is_none() {
        match policy.resolve(&request.url).await {
            Ok(addresses) => addresses,
            Err(error) if error.code == KernelErrorCode::CapabilityDenied => {
                audit_denied(actor_id, call_id, &hostname, &error.message);
                return reply(socket, "403 Forbidden", &error.message).await;
            }
            Err(_) => {
                return reply(
                    socket,
                    "502 Bad Gateway",
                    "Could not resolve proxy destination",
                )
                .await;
            }
        }
    } else {
        Vec::new()
    };

    if request.method == reqwest::Method::CONNECT {
        let server = tokio::time::timeout(CONNECT_TIMEOUT, async {
            if let Some(upstream) = upstream {
                connect_upstream(upstream, &hostname).await
            } else {
                Ok(Box::new(TcpStream::connect(addresses.as_slice()).await?) as Box<dyn Tunnel>)
            }
        })
        .await;
        let Ok(Ok(mut server)) = server else {
            return reply(
                socket,
                "502 Bad Gateway",
                "Could not connect to proxy destination",
            )
            .await;
        };
        socket
            .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            .await?;
        server.write_all(&request.trailing).await?;
        tokio::io::copy_bidirectional(socket, &mut server).await?;
        return Ok(());
    }

    let builder = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(CONNECT_TIMEOUT);
    let client = match upstream {
        Some(upstream) => {
            builder.proxy(reqwest::Proxy::all(upstream.url.as_str()).map_err(io::Error::other)?)
        }
        None => builder.resolve_to_addrs(&hostname, &addresses),
    }
    .build()
    .map_err(io::Error::other)?;
    let result = client
        .request(request.method.clone(), request.url)
        .headers(request.headers)
        .send()
        .await;
    let Ok(response) = result else {
        return reply(socket, "502 Bad Gateway", "HTTP proxy request failed").await;
    };
    let status = response.status();
    let mut head = format!(
        "HTTP/1.1 {} {}\r\nConnection: close\r\n",
        status.as_u16(),
        status.canonical_reason().unwrap_or_default()
    )
    .into_bytes();
    // Missing lengths are framed by closing the connection. Redirects are returned
    // to the caller, so a redirected request must independently pass the host policy.
    for (name, value) in response.headers() {
        if !matches!(
            name.as_str(),
            "content-type"
                | "content-length"
                | "content-encoding"
                | "content-range"
                | "location"
                | "etag"
                | "last-modified"
                | "cache-control"
                | "accept-ranges"
        ) {
            continue;
        }
        head.extend_from_slice(name.as_str().as_bytes());
        head.extend_from_slice(b": ");
        head.extend_from_slice(value.as_bytes());
        head.extend_from_slice(b"\r\n");
    }
    head.extend_from_slice(b"\r\n");
    socket.write_all(&head).await?;
    if request.method != reqwest::Method::HEAD {
        let mut chunks = response.bytes_stream();
        while let Some(chunk) = chunks.next().await {
            socket.write_all(&chunk.map_err(io::Error::other)?).await?;
        }
    }
    Ok(())
}

trait Tunnel: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Tunnel for T {}

async fn connect_upstream(
    upstream: &EgressUpstream,
    hostname: &str,
) -> io::Result<Box<dyn Tunnel>> {
    let host = upstream.url.host().expect("validated upstream").to_string();
    let host = host.trim_start_matches('[').trim_end_matches(']');
    let port = upstream
        .url
        .port_or_known_default()
        .expect("validated upstream");
    let tcp = TcpStream::connect((host, port)).await?;
    let mut stream: Box<dyn Tunnel> = if upstream.url.scheme() == "https" {
        use std::sync::{Arc, OnceLock};
        use tokio_rustls::rustls::{self, pki_types::ServerName};
        static CONFIG: OnceLock<Arc<rustls::ClientConfig>> = OnceLock::new();
        let config = CONFIG.get_or_init(|| {
            Arc::new(
                rustls::ClientConfig::builder()
                    .with_root_certificates(rustls::RootCertStore::from_iter(
                        webpki_roots::TLS_SERVER_ROOTS.iter().cloned(),
                    ))
                    .with_no_client_auth(),
            )
        });
        let name = ServerName::try_from(host.to_owned()).map_err(io::Error::other)?;
        Box::new(
            tokio_rustls::TlsConnector::from(config.clone())
                .connect(name, tcp)
                .await?,
        )
    } else {
        Box::new(tcp)
    };
    stream
        .write_all(
            format!("CONNECT {hostname}:443 HTTP/1.1\r\nHost: {hostname}:443\r\n\r\n").as_bytes(),
        )
        .await?;
    // Do not acknowledge CONNECT to the sandbox before the upstream accepted it.
    // Read only the headers; buffered tunnel bytes must stay in the stream.
    let mut head = Vec::new();
    while head.len() < MAX_HEADER_BYTES && !head.ends_with(b"\r\n\r\n") {
        head.push(stream.read_u8().await?);
    }
    if !head.ends_with(b"\r\n\r\n") {
        return Err(io::Error::other(
            "Upstream CONNECT response headers exceeded limit",
        ));
    }
    let line = head.split(|b| *b == b'\n').next().unwrap_or_default();
    let mut fields = line
        .strip_suffix(b"\r")
        .unwrap_or(line)
        .split(|b| *b == b' ');
    if !matches!(fields.next(), Some(b"HTTP/1.0" | b"HTTP/1.1")) || fields.next() != Some(b"200") {
        return Err(io::Error::other("Upstream rejected CONNECT"));
    }
    Ok(stream)
}

async fn reply(socket: &mut UnixStream, status: &str, message: &str) -> io::Result<()> {
    let response = format!(
        "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: {}\r\n\r\n{message}",
        message.len()
    );
    socket.write_all(response.as_bytes()).await
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: [u8; 64] = [b'a'; 64];

    async fn exchange_with_token(path: &Path, bytes: &[u8], token: &[u8; 64]) -> String {
        let mut stream = UnixStream::connect(path).await.unwrap();
        stream.write_all(token).await.unwrap();
        stream.write_all(bytes).await.unwrap();
        let mut reply = String::new();
        stream.read_to_string(&mut reply).await.unwrap();
        reply
    }

    #[tokio::test]
    async fn egress_denials_fail_closed_and_listener_lifetime_is_private() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        let path = dir.path().join("egress.sock");
        let proxy = EgressProxy::start(
            &path,
            &["registry.npmjs.org".into()],
            "actor",
            "call",
            TOKEN,
        )
        .unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
        let denied = exchange_with_token(&path, b"", &[b'b'; 64]).await;
        assert!(denied.contains("Invalid broker credentials"), "{denied}");

        for (request, reason) in [
            (
                "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n",
                "outside",
            ),
            (
                "CONNECT 1.1.1.1:443 HTTP/1.1\r\nHost: 1.1.1.1:443\r\n\r\n",
                "IP-literal",
            ),
            (
                "GET http://127.1/ HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
                "IP-literal",
            ),
        ] {
            let reply = exchange_with_token(&path, request.as_bytes(), &TOKEN).await;
            assert!(reply.starts_with("HTTP/1.1 403"), "{reply}");
            assert!(reply.contains(reason), "{reply}");
        }

        for request in [
            "CONNECT registry.npmjs.org:22 HTTP/1.1\r\n\r\n",
            "GET http://registry.npmjs.org/ HTTP/1.1\r\nHost: example.com\r\n\r\n",
            "GET http://registry.npmjs.org/ HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n",
            "GET http://registry.npmjs.org/ HTTP/1.1\r\nContent-Length: 0\r\nContent-Length: 0\r\n\r\n",
        ] {
            let reply = exchange_with_token(&path, request.as_bytes(), &TOKEN).await;
            assert!(reply.starts_with("HTTP/1.1 400"), "{reply}");
        }
        drop(proxy);
        assert!(!path.exists());
        assert!(UnixStream::connect(&path).await.is_err());
    }

    #[test]
    fn upstream_configuration_is_explicit_and_validated() {
        for value in [
            "http://127.0.0.1:7890",
            "http://[::1]:8080",
            "https://proxy.example.org:8443",
        ] {
            assert!(EgressUpstream::parse(value).is_ok(), "{value}");
        }
        for value in [
            "http://localhost:7890",
            "http://10.0.0.1:7890",
            "http://127.0.0.1:0",
            "https://user:secret@proxy.example.org",
            "https://proxy.example.org/path",
            "https://proxy.example.org?key=secret",
            "socks5://127.0.0.1:7890",
        ] {
            let Err(error) = EgressUpstream::parse(value) else {
                panic!("accepted {value}");
            };
            assert!(!error.message.contains("secret"));
        }
    }

    #[tokio::test]
    async fn explicit_upstream_does_not_resolve_destination_locally_or_receive_denials() {
        let dir = tempfile::Builder::new()
            .permissions(std::fs::Permissions::from_mode(0o700))
            .tempdir()
            .unwrap();
        let path = dir.path().join("egress.sock");
        let tcp = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream =
            EgressUpstream::parse(&format!("http://{}", tcp.local_addr().unwrap())).unwrap();
        let _proxy = EgressProxy::start_with_upstream(
            &path,
            &["packages.example.invalid".into()],
            "actor",
            "call",
            TOKEN,
            Some(&upstream),
        )
        .unwrap();

        for request in [
            "CONNECT elsewhere.example.invalid:443 HTTP/1.1\r\n\r\n",
            "CONNECT 198.18.1.132:443 HTTP/1.1\r\n\r\n",
            "GET http://elsewhere.example.invalid/ HTTP/1.1\r\n\r\n",
        ] {
            let response = exchange_with_token(&path, request.as_bytes(), &TOKEN).await;
            assert!(response.starts_with("HTTP/1.1 403"), "{response}");
        }
        assert!(
            tokio::time::timeout(Duration::from_millis(30), tcp.accept())
                .await
                .is_err()
        );

        let server = tokio::spawn(async move {
            for (request, response) in [
                (
                    "GET http://packages.example.invalid/test HTTP/1.1",
                    "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                ),
                (
                    "CONNECT packages.example.invalid:443 HTTP/1.1",
                    "HTTP/1.1 200 OK\r\n\r\ntunnel",
                ),
                (
                    "CONNECT packages.example.invalid:443 HTTP/1.1",
                    "HTTP/1.1 407 Proxy Authentication Required\r\n\r\n",
                ),
            ] {
                let (mut conn, _) = tcp.accept().await.unwrap();
                let mut head = Vec::new();
                while !head.ends_with(b"\r\n\r\n") {
                    head.push(conn.read_u8().await.unwrap());
                }
                let head = String::from_utf8(head).unwrap();
                assert!(head.starts_with(request), "{head}");
                assert!(!head.contains("do-not-forward"), "{head}");
                conn.write_all(response.as_bytes()).await.unwrap();
            }
        });
        for (request, expected) in [
            (
                "GET http://packages.example.invalid/test HTTP/1.1\r\nProxy-Authorization: do-not-forward\r\n\r\n",
                "ok",
            ),
            (
                "CONNECT packages.example.invalid:443 HTTP/1.1\r\nProxy-Authorization: do-not-forward\r\n\r\n",
                "tunnel",
            ),
            (
                "CONNECT packages.example.invalid:443 HTTP/1.1\r\n\r\n",
                "Could not connect to proxy destination",
            ),
        ] {
            let response = tokio::time::timeout(
                Duration::from_secs(5),
                exchange_with_token(&path, request.as_bytes(), &TOKEN),
            )
            .await
            .unwrap();
            assert!(response.ends_with(expected), "{response}");
        }
        server.await.unwrap();
    }

    #[tokio::test]
    async fn upstream_http_redirect_is_returned_without_following_it() {
        let dir = tempfile::Builder::new()
            .permissions(std::fs::Permissions::from_mode(0o700))
            .tempdir()
            .unwrap();
        let path = dir.path().join("egress.sock");
        let tcp = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream =
            EgressUpstream::parse(&format!("http://{}", tcp.local_addr().unwrap())).unwrap();
        let _proxy = EgressProxy::start_with_upstream(
            &path,
            &["packages.example.invalid".into()],
            "actor",
            "redirect",
            TOKEN,
            Some(&upstream),
        )
        .unwrap();

        let server = tokio::spawn(async move {
            let (mut conn, _) = tcp.accept().await.unwrap();
            let mut head = Vec::new();
            while !head.ends_with(b"\r\n\r\n") {
                head.push(conn.read_u8().await.unwrap());
            }
            assert!(head.starts_with(b"GET http://packages.example.invalid/ HTTP/1.1"));
            conn.write_all(b"HTTP/1.1 302 Found\r\nLocation: http://denied.example.invalid/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap();
            drop(conn);
            assert!(
                tokio::time::timeout(Duration::from_millis(500), tcp.accept())
                    .await
                    .is_err()
            );
        });
        let original = tokio::time::timeout(
            Duration::from_secs(2),
            exchange_with_token(
                &path,
                b"GET http://packages.example.invalid/ HTTP/1.1\r\n\r\n",
                &TOKEN,
            ),
        )
        .await
        .unwrap();
        assert!(original.starts_with("HTTP/1.1 302"), "{original}");
        assert!(
            original.contains("location: http://denied.example.invalid/"),
            "{original}"
        );
        let denied = exchange_with_token(
            &path,
            b"GET http://denied.example.invalid/ HTTP/1.1\r\n\r\n",
            &TOKEN,
        )
        .await;
        assert!(denied.starts_with("HTTP/1.1 403"), "{denied}");
        server.await.unwrap();
    }

    #[tokio::test]
    #[ignore = "requires curl and network access to the public npm registry"]
    async fn live_registry_get_and_connect_over_the_unix_socket() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        let path = dir.path().join("egress.sock");
        let upstream = std::env::var("DUYA_EGRESS_TEST_UPSTREAM")
            .ok()
            .map(|value| EgressUpstream::parse(&value).unwrap());
        let _proxy = EgressProxy::start_with_upstream(
            &path,
            &["registry.npmjs.org".into()],
            "actor",
            "call",
            TOKEN,
            upstream.as_ref(),
        )
        .unwrap();
        let tcp = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_url = format!("http://{}", tcp.local_addr().unwrap());
        let bridge = tokio::spawn(async move {
            let mut tasks = JoinSet::new();
            loop {
                let (mut client, _) = tcp.accept().await.unwrap();
                let mut outbound = UnixStream::connect(&path).await.unwrap();
                tasks.spawn(async move {
                    outbound.write_all(&TOKEN).await.unwrap();
                    let _ = tokio::io::copy_bidirectional(&mut client, &mut outbound).await;
                });
            }
        });
        for scheme in ["http", "https"] {
            let url = format!("{scheme}://registry.npmjs.org/is-number/latest");
            let result = tokio::process::Command::new("curl")
                .args([
                    "--silent",
                    "--show-error",
                    "--fail",
                    "--location",
                    "--max-time",
                    "15",
                    "--proxy",
                    &proxy_url,
                    "--noproxy",
                    "",
                    &url,
                ])
                .output()
                .await
                .unwrap();
            assert!(
                result.status.success(),
                "{scheme}: {}",
                String::from_utf8_lossy(&result.stderr)
            );
            let data: serde_json::Value = serde_json::from_slice(&result.stdout).unwrap();
            assert_eq!(data["name"], "is-number");
        }
        bridge.abort();
    }

    #[tokio::test]
    async fn an_allowed_name_can_never_target_loopback() {
        let url = Url::parse("https://localhost/").unwrap();
        assert!(
            EgressPolicy::proxy(&["localhost".into()])
                .resolve(&url)
                .await
                .unwrap_err()
                .code
                == KernelErrorCode::CapabilityDenied
        );
        for ip in ["::ffff:127.0.0.1", "198.18.1.132", "198.19.255.254"] {
            assert!(super::super::is_blocked_ssrf_ip(ip.parse().unwrap()));
        }
    }
}
