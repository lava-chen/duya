//! Shared lifecycle primitives for locally configured model services.
//!
//! Configuration is trusted host configuration, never an actor-supplied command.
use std::{
    process::Stdio,
    sync::{
        Arc, Weak,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use serde::{Deserialize, Serialize};
use tokio::{
    process::{Child, Command},
    sync::{Mutex, OwnedMutexGuard, OwnedSemaphorePermit, Semaphore, watch},
    time::{Instant, sleep, timeout},
};
use tokio_util::sync::CancellationToken;
use url::{Host, Url};

const PROBE_TIMEOUT: Duration = Duration::from_secs(2);
const PROBE_INTERVAL: Duration = Duration::from_millis(100);
#[cfg(target_os = "linux")]
const STOP_GRACE: Duration = Duration::from_secs(8);
const RESTART_COOLDOWN: Duration = Duration::from_secs(1);
const MAX_HEALTH_BODY: usize = 1024 * 1024;
const HEALTH_CACHE_TTL: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ServiceMode {
    External,
    AutoStart,
    Managed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExitPolicy {
    Stop,
    Detach,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServiceConfig {
    pub mode: ServiceMode,
    pub endpoint: String,
    pub health_path: String,
    #[serde(default)]
    pub command: Vec<String>,
    pub on_exit: ExitPolicy,
    pub startup_timeout_ms: u64,
    pub load_timeout_ms: u64,
    pub max_concurrency: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ServiceState {
    Standby,
    StartingService,
    Connected,
    Disconnected,
}

#[derive(Debug, Clone, Copy)]
enum HealthProtocol {
    OpenAi,
    Ollama,
    ExplicitStatus,
}

impl HealthProtocol {
    fn for_path(path: &str) -> Self {
        let path = path.trim_end_matches('/');
        if path.ends_with("/v1/models") {
            Self::OpenAi
        } else if path.ends_with("/api/tags") {
            Self::Ollama
        } else {
            Self::ExplicitStatus
        }
    }

    fn accepts(self, body: &serde_json::Value) -> bool {
        fn id(value: Option<&serde_json::Value>) -> bool {
            value
                .and_then(serde_json::Value::as_str)
                .is_some_and(|value| !value.trim().is_empty())
        }
        match self {
            // Empty catalogs are valid; they mean no model is installed, not a bad probe.
            Self::OpenAi => body
                .get("data")
                .and_then(serde_json::Value::as_array)
                .is_some_and(|models| models.iter().all(|model| id(model.get("id")))),
            Self::Ollama => body
                .get("models")
                .and_then(serde_json::Value::as_array)
                .is_some_and(|models| {
                    models
                        .iter()
                        .all(|model| id(model.get("name")) || id(model.get("model")))
                }),
            // A generic endpoint must explicitly report success, not just return HTTP 200 JSON.
            Self::ExplicitStatus => matches!(
                body.get("status").and_then(serde_json::Value::as_str),
                Some("ok" | "healthy" | "ready")
            ),
        }
    }
}

fn is_loopback(endpoint: &Url) -> bool {
    match endpoint.host() {
        Some(Host::Domain(domain)) => domain.eq_ignore_ascii_case("localhost"),
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

struct OwnedProcess {
    child: Child,
    id: u32,
    detach: bool,
}

impl OwnedProcess {
    fn spawn(command: &[String]) -> std::io::Result<Self> {
        let mut cmd = Command::new(&command[0]);
        cmd.args(&command[1..])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        // Unix cleanup is group-wide and independent of the leader's exit status.
        // OwnedProcess implements kill-on-drop without killing a successfully detached service.
        #[cfg(unix)]
        cmd.process_group(0);
        let child = cmd.spawn()?;
        let id = child.id().expect("a newly spawned child has an ID");
        Ok(Self {
            child,
            id,
            detach: false,
        })
    }

    #[cfg(target_os = "linux")]
    fn exited(&mut self) -> std::io::Result<bool> {
        // Observe the exit without reaping first: the leader's PID cannot be recycled
        // until stop() has signaled its group and waited for it.
        let mut exit_info = std::mem::MaybeUninit::<libc::siginfo_t>::zeroed();
        let result = unsafe {
            libc::waitid(
                libc::P_PID,
                self.id as libc::id_t,
                exit_info.as_mut_ptr(),
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            )
        };
        if result == -1 {
            return Err(std::io::Error::last_os_error());
        }
        // POSIX specifies a zero si_pid when WNOHANG found no exited child.
        Ok(unsafe { exit_info.assume_init().si_pid() } != 0)
    }

    #[cfg(not(target_os = "linux"))]
    fn exited(&mut self) -> std::io::Result<bool> {
        self.child.try_wait().map(|result| result.is_some())
    }

    fn kill(&mut self) {
        #[cfg(unix)]
        {
            // SAFETY: id came from our child after creating a process group with that ID.
            // A negative PID targets that group, never a configured or discovered endpoint.
            if let Ok(group) = libc::pid_t::try_from(self.id) {
                unsafe {
                    libc::kill(-group, libc::SIGKILL);
                }
            }
        }
        // Best effort if the platform has no process groups, or group signaling failed.
        let _ = self.child.start_kill();
    }

    async fn stop(mut self) {
        #[cfg(target_os = "linux")]
        if matches!(self.exited(), Ok(false)) {
            // Give the foreground supervisor time to close its engine, which may be
            // in a different process group. Keep the leader unreaped until cleanup.
            if let Ok(pid) = libc::pid_t::try_from(self.id) {
                // SAFETY: the PID belongs to this unreaped child.
                unsafe { libc::kill(pid, libc::SIGTERM) };
            }
            let _ = timeout(STOP_GRACE, async {
                while matches!(self.exited(), Ok(false)) {
                    sleep(Duration::from_millis(20)).await;
                }
            })
            .await;
        }
        self.kill();
        let _ = self.child.wait().await;
        // Never signal the numeric group twice after reaping its leader.
        self.detach = true;
    }
}

impl Drop for OwnedProcess {
    fn drop(&mut self) {
        if !self.detach {
            self.kill();
        }
    }
}

struct Inner {
    child: Option<OwnedProcess>,
    failed_until: Option<Instant>,
    last_healthy_at: Option<Instant>,
}

/// One instance per provider, shared by every caller for that provider.
pub struct ModelService {
    config: ServiceConfig,
    health_url: Url,
    health_protocol: HealthProtocol,
    client: reqwest::Client,
    inner: Arc<Mutex<Inner>>,
    permits: Arc<Semaphore>,
    state: watch::Sender<ServiceState>,
    generation: Arc<AtomicU64>,
    closing: CancellationToken,
}

impl ModelService {
    pub fn new(config: ServiceConfig) -> Result<Self, String> {
        let endpoint =
            Url::parse(&config.endpoint).map_err(|e| format!("invalid endpoint: {e}"))?;
        if !matches!(endpoint.scheme(), "http" | "https")
            || endpoint.host_str().is_none()
            || !endpoint.username().is_empty()
            || endpoint.password().is_some()
            || endpoint.query().is_some()
            || endpoint.fragment().is_some()
        {
            return Err("invalid service endpoint".into());
        }
        if !config.health_path.starts_with('/')
            || config.health_path.starts_with("//")
            || config.health_path.contains(['?', '#', '\\'])
            || config
                .health_path
                .chars()
                .any(|c| c.is_whitespace() || c.is_control())
        {
            return Err("health_path must be an absolute protocol path".into());
        }
        if config.max_concurrency == 0
            || config.max_concurrency > Semaphore::MAX_PERMITS
            || config.startup_timeout_ms == 0
            || config.load_timeout_ms == 0
        {
            return Err("concurrency and timeouts must be positive and supported".into());
        }
        let loopback = is_loopback(&endpoint);
        if config.mode != ServiceMode::External {
            if config.command.first().is_none_or(|s| s.trim().is_empty()) {
                return Err("a command is required".into());
            }
            if !loopback {
                return Err("managed commands require a loopback endpoint".into());
            }
        }
        let mut health_url = endpoint;
        // Set only the path: do not allow URL joining to reinterpret the authority.
        health_url.set_path(&config.health_path);
        let health_protocol = HealthProtocol::for_path(health_url.path());
        let mut builder = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none());
        if loopback {
            builder = builder.no_proxy();
        }
        let client = builder.build().map_err(|e| e.to_string())?;
        let (state, _) = watch::channel(ServiceState::Standby);
        Ok(Self {
            permits: Arc::new(Semaphore::new(config.max_concurrency)),
            config,
            health_url,
            health_protocol,
            client,
            inner: Arc::new(Mutex::new(Inner {
                child: None,
                failed_until: None,
                last_healthy_at: None,
            })),
            state,
            generation: Arc::new(AtomicU64::new(0)),
            closing: CancellationToken::new(),
        })
    }

    pub(crate) fn max_concurrency(&self) -> usize {
        self.config.max_concurrency
    }

    pub fn endpoint(&self) -> &str {
        &self.config.endpoint
    }

    pub fn load_timeout_ms(&self) -> u64 {
        self.config.load_timeout_ms
    }

    pub fn subscribe(&self) -> watch::Receiver<ServiceState> {
        self.state.subscribe()
    }

    pub fn state(&self) -> ServiceState {
        *self.state.borrow()
    }

    /// Changes when readiness succeeds after a new connection or observed loss.
    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }

    /// Serialize probes and startup. Once admitted, the transaction survives caller
    /// cancellation so that a child is always made ready or stopped at the deadline.
    pub async fn ensure_ready(&self) -> Result<(), String> {
        let inner = tokio::select! {
            biased;
            _ = self.closing.cancelled() => return Err("model service is closed".into()),
            guard = self.inner.clone().lock_owned() => guard,
        };
        let probe = Probe {
            client: self.client.clone(),
            url: self.health_url.clone(),
            protocol: self.health_protocol,
        };
        let config = self.config.clone();
        let state = self.state.clone();
        let owner = Arc::downgrade(&self.inner);
        let generation = self.generation.clone();
        let closing = self.closing.clone();
        tokio::spawn(async move {
            tokio::select! {
                biased;
                _ = closing.cancelled() => Err("model service is closed".into()),
                result = ensure_ready_locked(config, probe, owner, inner, state, generation) => result,
            }
        })
        .await
        .map_err(|e| format!("service readiness task failed: {e}"))?
    }

    /// Hold this permit until the entire inference stream has finished or been cancelled.
    pub async fn acquire(&self) -> Result<OwnedSemaphorePermit, String> {
        self.permits
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| "model service is closed".into())
    }

    pub async fn shutdown(&self) {
        self.closing.cancel();
        self.permits.close();
        let mut inner = self.inner.lock().await;
        if let Some(child) = inner.child.take() {
            if self.config.on_exit == ExitPolicy::Stop {
                child.stop().await;
            }
        }
        inner.failed_until = None;
        inner.last_healthy_at = None;
        self.state.send_replace(ServiceState::Standby);
    }
}

struct Probe {
    client: reqwest::Client,
    url: Url,
    protocol: HealthProtocol,
}

impl Probe {
    async fn healthy(&self) -> bool {
        // Bound the complete HTTP exchange, including a slowly streaming JSON body.
        timeout(PROBE_TIMEOUT, async {
            let mut response = self.client.get(self.url.clone()).send().await.ok()?;
            if !response.status().is_success() {
                return None;
            }
            let mut data = Vec::new();
            while let Some(chunk) = response.chunk().await.ok()? {
                if chunk.len() > MAX_HEALTH_BODY - data.len() {
                    return None;
                }
                data.extend_from_slice(&chunk);
            }
            let payload = serde_json::from_slice(&data).ok()?;
            self.protocol.accepts(&payload).then_some(())
        })
        .await
        .is_ok_and(|result| result.is_some())
    }
}

async fn reap_exited(inner: &mut Inner) -> Result<bool, String> {
    if let Some(child) = inner.child.as_mut() {
        if child.exited().map_err(|e| e.to_string())? {
            if let Some(child) = inner.child.take() {
                child.stop().await;
            }
            return Ok(true);
        }
    }
    Ok(false)
}

async fn ensure_ready_locked(
    config: ServiceConfig,
    probe: Probe,
    owner: Weak<Mutex<Inner>>,
    mut inner: OwnedMutexGuard<Inner>,
    state: watch::Sender<ServiceState>,
    generation: Arc<AtomicU64>,
) -> Result<(), String> {
    // Reap before probing so a descendant of a dead process isn't mistaken for an external service.
    if reap_exited(&mut inner).await? {
        inner.last_healthy_at = None;
        state.send_replace(ServiceState::Disconnected);
    }
    if *state.borrow() == ServiceState::Connected
        && inner
            .last_healthy_at
            .is_some_and(|at| at.elapsed() < HEALTH_CACHE_TTL)
        && (config.mode != ServiceMode::Managed || inner.child.is_some())
    {
        return Ok(());
    }
    let deadline = Instant::now() + Duration::from_millis(config.startup_timeout_ms);
    let initially_healthy = match config.mode {
        ServiceMode::External => probe.healthy().await,
        _ => timeout_at_deadline(deadline, probe.healthy()).await,
    };
    // A launcher might exit while its initially healthy endpoint is being probed.
    let exited_during_probe = reap_exited(&mut inner).await?;
    if exited_during_probe {
        inner.last_healthy_at = None;
        state.send_replace(ServiceState::Disconnected);
    }
    if initially_healthy && !exited_during_probe {
        if config.mode == ServiceMode::Managed && inner.child.is_none() {
            inner.last_healthy_at = None;
            state.send_replace(ServiceState::Disconnected);
            return Err("managed endpoint is already served by an unowned process".into());
        }
        inner.last_healthy_at = Some(Instant::now());
        mark_connected(&state, &generation);
        return Ok(());
    }
    if config.mode == ServiceMode::External {
        inner.last_healthy_at = None;
        state.send_replace(ServiceState::Disconnected);
        return Err("external service is unavailable".into());
    }
    if let Some(until) = inner.failed_until {
        if Instant::now() < until {
            return Err("model service restart is cooling down after a failed start".into());
        }
    }

    state.send_replace(ServiceState::StartingService);
    let start = async {
        if inner.child.is_none() && Instant::now() < deadline {
            inner.child = Some(
                OwnedProcess::spawn(&config.command)
                    .map_err(|e| format!("failed to start model service: {e}"))?,
            );
        }
        while Instant::now() < deadline && inner.child.is_some() {
            if reap_exited(&mut inner).await? {
                return Err("model service exited before becoming ready".into());
            }
            if timeout_at_deadline(deadline, probe.healthy()).await {
                if !reap_exited(&mut inner).await? {
                    return Ok(());
                }
                return Err("model service exited before becoming ready".into());
            }
            sleep(PROBE_INTERVAL.min(deadline.saturating_duration_since(Instant::now()))).await;
        }
        Err("model service failed to become ready".into())
    }
    .await;

    match start {
        Ok(()) => {
            inner.failed_until = None;
            inner.last_healthy_at = Some(Instant::now());
            if let Some(child) = inner.child.as_mut() {
                let id = child.id;
                // Only a successfully started service may outlive us.
                let detached = config.on_exit == ExitPolicy::Detach;
                if !child.detach && detached {
                    child.detach = true;
                }
                watch_child(owner, state.clone(), id);
            }
            mark_connected(&state, &generation);
            Ok(())
        }
        Err(error) => {
            if let Some(child) = inner.child.take() {
                child.stop().await;
            }
            inner.failed_until = Some(Instant::now() + RESTART_COOLDOWN);
            inner.last_healthy_at = None;
            state.send_replace(ServiceState::Disconnected);
            Err(error)
        }
    }
}

fn mark_connected(state: &watch::Sender<ServiceState>, generation: &AtomicU64) {
    if *state.borrow() != ServiceState::Connected {
        generation.fetch_add(1, Ordering::Release);
        state.send_replace(ServiceState::Connected);
    }
}

async fn timeout_at_deadline(deadline: Instant, work: impl Future<Output = bool>) -> bool {
    tokio::time::timeout_at(deadline, work)
        .await
        .unwrap_or(false)
}

fn watch_child(owner: Weak<Mutex<Inner>>, state: watch::Sender<ServiceState>, id: u32) {
    tokio::spawn(async move {
        loop {
            sleep(PROBE_INTERVAL).await;
            let Some(owner) = owner.upgrade() else {
                break;
            };
            let mut inner = owner.lock().await;
            if inner.child.as_ref().is_none_or(|child| child.id != id) {
                break;
            }
            if reap_exited(&mut inner).await.unwrap_or(false) {
                inner.failed_until = Some(Instant::now() + RESTART_COOLDOWN);
                inner.last_healthy_at = None;
                state.send_replace(ServiceState::Disconnected);
                break;
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    fn config(endpoint: String) -> ServiceConfig {
        ServiceConfig {
            mode: ServiceMode::External,
            endpoint,
            health_path: "/v1/models".into(),
            command: vec![],
            on_exit: ExitPolicy::Stop,
            startup_timeout_ms: 200,
            load_timeout_ms: 1000,
            max_concurrency: 1,
        }
    }

    #[tokio::test]
    async fn protocol_probe_and_external_ownership() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for body in [
                "not json",
                "{}",
                r#"{"data":[{"id":"ready"}]}"#,
                r#"{"data":[]}"#,
            ] {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = [0; 1024];
                let size = socket.read(&mut request).await.unwrap();
                assert!(String::from_utf8_lossy(&request[..size]).starts_with("GET /v1/models "));
                let reply = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                socket.write_all(reply.as_bytes()).await.unwrap();
            }
        });
        let service = ModelService::new(config(format!("http://{addr}"))).unwrap();
        assert!(service.ensure_ready().await.is_err());
        assert_eq!(service.state(), ServiceState::Disconnected);
        assert!(service.ensure_ready().await.is_err());
        service.ensure_ready().await.unwrap();
        assert_eq!(service.generation(), 1);
        service.shutdown().await;
        assert!(service.ensure_ready().await.is_err());
        assert!(service.acquire().await.is_err());
        let reattached = ModelService::new(config(format!("http://{addr}"))).unwrap();
        reattached.ensure_ready().await.unwrap();
        assert_eq!(reattached.generation(), 1);
        server.await.unwrap();
    }

    #[test]
    fn checks_health_shapes_for_each_protocol() {
        use serde_json::json;
        assert!(HealthProtocol::for_path("/v1/models").accepts(&json!({"data":[{"id":"qwen"}]})));
        assert!(!HealthProtocol::for_path("/v1/models").accepts(&json!({"data":[{"id":" "}]})));
        assert!(!HealthProtocol::for_path("/v1/models").accepts(&json!({"data":{"id":"qwen"}})));
        assert!(
            HealthProtocol::for_path("/api/tags").accepts(&json!({"models":[{"name":"qwen"}]}))
        );
        assert!(
            HealthProtocol::for_path("/api/tags").accepts(&json!({"models":[{"model":"qwen"}]}))
        );
        assert!(
            !HealthProtocol::for_path("/api/tags").accepts(&json!({"models":[{"name": false}]}))
        );
        assert!(HealthProtocol::for_path("/health").accepts(&json!({"status":"ready"})));
        assert!(!HealthProtocol::for_path("/health").accepts(&json!({"status":"starting"})));
        assert!(!HealthProtocol::for_path("/health").accepts(&json!({})));
    }

    #[tokio::test]
    async fn auto_start_attaches_but_managed_refuses_a_healthy_unowned_service() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for _ in 0..3 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut buffer = [0; 1024];
                assert!(socket.read(&mut buffer).await.unwrap() > 0);
                socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"data\":[]}").await.unwrap();
            }
        });
        let mut cfg = config(format!("http://{addr}"));
        cfg.command = vec!["nonexistent-duya-test-command".into()];
        cfg.mode = ServiceMode::Managed;
        let managed = ModelService::new(cfg.clone()).unwrap();
        assert!(
            managed
                .ensure_ready()
                .await
                .unwrap_err()
                .contains("unowned")
        );
        assert_eq!(managed.generation(), 0);
        cfg.mode = ServiceMode::AutoStart;
        let via_auto = ModelService::new(cfg.clone()).unwrap();
        via_auto.ensure_ready().await.unwrap();
        assert_eq!(via_auto.state(), ServiceState::Connected);
        via_auto.shutdown().await;
        assert!(via_auto.ensure_ready().await.is_err());
        ModelService::new(cfg)
            .unwrap()
            .ensure_ready()
            .await
            .unwrap();
        server.await.unwrap();
    }

    #[tokio::test]
    async fn does_not_follow_health_redirects() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0; 1024];
            assert!(socket.read(&mut request).await.unwrap() > 0);
            socket.write_all(format!(
                "HTTP/1.1 302 Found\r\nLocation: http://{addr}/unexpected\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            ).as_bytes()).await.unwrap();
            drop(socket);
            assert!(
                timeout(Duration::from_millis(150), listener.accept())
                    .await
                    .is_err()
            );
        });
        let service = ModelService::new(config(format!("http://{addr}"))).unwrap();
        assert!(service.ensure_ready().await.is_err());
        server.await.unwrap();
    }

    #[cfg(unix)]
    fn fixture_command(
        dir: &std::path::Path,
        addr: std::net::SocketAddr,
        serve: bool,
    ) -> Vec<String> {
        vec![
            "/bin/sh".into(),
            "-c".into(),
            r#"echo started >> "$1/starts"
               (while :; do echo . >> "$1/heartbeat"; sleep 0.03; done) &
               export DUYA_TEST_MODEL_FIXTURE_DIR="$1" DUYA_TEST_MODEL_FIXTURE_ADDR="$2" DUYA_TEST_MODEL_FIXTURE_SERVE="$3"
               exec "$4" --exact model_service::tests::lifecycle_fixture"#.into(),
            "duya-fixture".into(),
            dir.to_str().unwrap().into(),
            addr.to_string(),
            if serve { "yes" } else { "no" }.into(),
            std::env::current_exe().unwrap().to_str().unwrap().into(),
        ]
    }

    // Re-execute the test binary instead of requiring an installed inference runtime.
    #[cfg(unix)]
    #[test]
    fn lifecycle_fixture() {
        use std::io::{Read, Write};
        let Some(dir) = std::env::var_os("DUYA_TEST_MODEL_FIXTURE_DIR") else {
            return;
        };
        let dir = std::path::PathBuf::from(dir);
        let serve = std::env::var("DUYA_TEST_MODEL_FIXTURE_SERVE")
            .ok()
            .as_deref()
            == Some("yes");
        let listener = serve.then(|| {
            let addr = std::env::var("DUYA_TEST_MODEL_FIXTURE_ADDR").unwrap();
            let listener = std::net::TcpListener::bind(addr).unwrap();
            listener.set_nonblocking(true).unwrap();
            listener
        });
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while !dir.join("exit").exists() && std::time::Instant::now() < deadline {
            if let Some(Ok((mut socket, _))) = listener.as_ref().map(std::net::TcpListener::accept)
            {
                socket
                    .set_read_timeout(Some(Duration::from_millis(300)))
                    .unwrap();
                let mut buffer = [0; 1024];
                if socket.read(&mut buffer).is_ok_and(|read| read > 0) {
                    let _ = socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"data\":[]}");
                }
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[cfg(unix)]
    fn fixture_config(dir: &std::path::Path, serve: bool) -> ServiceConfig {
        let port = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let addr = port.local_addr().unwrap();
        let mut cfg = config(format!("http://{addr}"));
        cfg.mode = ServiceMode::AutoStart;
        cfg.command = fixture_command(dir, addr, serve);
        cfg.startup_timeout_ms = if serve { 3000 } else { 300 };
        cfg
    }

    #[cfg(unix)]
    async fn assert_heartbeat_stopped(dir: &std::path::Path) {
        sleep(Duration::from_millis(50)).await;
        let first = std::fs::metadata(dir.join("heartbeat")).unwrap().len();
        sleep(Duration::from_millis(120)).await;
        assert_eq!(
            first,
            std::fs::metadata(dir.join("heartbeat")).unwrap().len()
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn launches_once_for_parallel_requests_and_stops_the_owned_group() {
        let dir = tempfile::tempdir().unwrap();
        let service = ModelService::new(fixture_config(dir.path(), true)).unwrap();
        let (first, second, third) = tokio::join!(
            service.ensure_ready(),
            service.ensure_ready(),
            service.ensure_ready()
        );
        first.unwrap();
        second.unwrap();
        third.unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.path().join("starts")).unwrap(),
            "started\n"
        );
        assert_eq!(service.generation(), 1);
        service.shutdown().await;
        assert_eq!(service.state(), ServiceState::Standby);
        assert_heartbeat_stopped(dir.path()).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cleans_descendants_when_the_service_leader_exits() {
        let dir = tempfile::tempdir().unwrap();
        let service = ModelService::new(fixture_config(dir.path(), true)).unwrap();
        service.ensure_ready().await.unwrap();
        let mut state = service.subscribe();
        std::fs::write(dir.path().join("exit"), "").unwrap();
        timeout(
            Duration::from_secs(2),
            state.wait_for(|s| *s == ServiceState::Disconnected),
        )
        .await
        .unwrap()
        .unwrap();
        assert_heartbeat_stopped(dir.path()).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shutdown_interrupts_a_slow_start_and_reaps_its_partial_group() {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = fixture_config(dir.path(), false);
        cfg.startup_timeout_ms = 15_000;
        cfg.on_exit = ExitPolicy::Detach;
        let service = Arc::new(ModelService::new(cfg).unwrap());
        let task = {
            let service = Arc::clone(&service);
            tokio::spawn(async move { service.ensure_ready().await })
        };
        timeout(Duration::from_secs(2), async {
            while !dir.path().join("heartbeat").exists() {
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        timeout(Duration::from_secs(1), service.shutdown())
            .await
            .unwrap();
        assert!(task.await.unwrap().is_err());
        assert_heartbeat_stopped(dir.path()).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cancelled_start_times_out_cleans_owned_group_and_cools_down_even_in_detach_mode() {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = fixture_config(dir.path(), false);
        cfg.on_exit = ExitPolicy::Detach;
        let service = Arc::new(ModelService::new(cfg).unwrap());
        let mut state = service.subscribe();
        let task = {
            let service = service.clone();
            tokio::spawn(async move { service.ensure_ready().await })
        };
        timeout(
            Duration::from_secs(2),
            state.wait_for(|s| *s == ServiceState::StartingService),
        )
        .await
        .unwrap()
        .unwrap();
        task.abort();
        timeout(
            Duration::from_secs(2),
            state.wait_for(|s| *s == ServiceState::Disconnected),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(
            service
                .ensure_ready()
                .await
                .unwrap_err()
                .contains("cooling down")
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join("starts")).unwrap(),
            "started\n"
        );
        assert_heartbeat_stopped(dir.path()).await;
    }

    #[tokio::test]
    async fn permits_are_held_until_stream_completion() {
        let service = ModelService::new(config("http://127.0.0.1:1".into())).unwrap();
        let first = service.acquire().await.unwrap();
        assert!(
            timeout(Duration::from_millis(20), service.acquire())
                .await
                .is_err()
        );
        drop(first);
        assert!(
            timeout(Duration::from_millis(100), service.acquire())
                .await
                .unwrap()
                .is_ok()
        );
    }

    #[test]
    fn rejects_unsafe_or_invalid_configuration() {
        let mut cfg = config("http://example.com".into());
        cfg.mode = ServiceMode::AutoStart;
        cfg.command = vec!["service".into()];
        assert!(ModelService::new(cfg).is_err());
        let mut cfg = config("http://localhost".into());
        cfg.health_path = "//elsewhere".into();
        assert!(ModelService::new(cfg).is_err());
        let mut cfg = config("http://localhost".into());
        cfg.max_concurrency = 0;
        assert!(ModelService::new(cfg).is_err());
        let mut cfg = config("http://localhost".into());
        cfg.health_path = r"/\elsewhere".into();
        assert!(ModelService::new(cfg).is_err());
    }

    #[tokio::test]
    async fn ensure_ready_caches_health_probe_within_ttl() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = Arc::new(AtomicU64::new(0));
        let hits_srv = Arc::clone(&hits);
        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                hits_srv.fetch_add(1, Ordering::Relaxed);
                let mut buf = [0; 1024];
                let _ = socket.read(&mut buf).await;
                let body = r#"{"data":[{"id":"ready"}]}"#;
                let reply = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = socket.write_all(reply.as_bytes()).await;
            }
        });

        let service = ModelService::new(config(format!("http://{addr}"))).unwrap();
        service.ensure_ready().await.unwrap();
        service.ensure_ready().await.unwrap();
        service.ensure_ready().await.unwrap();
        assert_eq!(hits.load(Ordering::Relaxed), 1);
        server.abort();
    }
}
