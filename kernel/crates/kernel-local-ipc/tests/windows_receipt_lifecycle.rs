//! Native Windows transport fixture. Uses real child handles and local named
//! pipes, not a model provider. Managed route revocation needs a higher-level
//! Kernel test; transport acceptance must not be mistaken for actor approval.
#![cfg(windows)]

use std::{
    io::ErrorKind,
    process::{Child, Command, Stdio},
    sync::atomic::{AtomicU32, Ordering},
    time::Duration,
};

use kernel_local_ipc::windows::{LocalRequestError, bind_current_logon, request_from_child};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    time::{Instant, sleep, timeout},
};

const SUFFIX_ENV: &str = "DUYA_RECEIPT_FIXTURE_SUFFIX";
const MODE_ENV: &str = "DUYA_RECEIPT_FIXTURE_MODE";
const REQUEST: &[u8] = br#"{"frame":"call","id":"once","epoch":null,"op":"fixture","payload":{}}"#;
static NEXT_ID: AtomicU32 = AtomicU32::new(1);

struct ChildFixture(Child);

impl Drop for ChildFixture {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn spawn(mode: &str) -> (String, ChildFixture) {
    let suffix = format!(
        "{:032x}",
        (u128::from(std::process::id()) << 32)
            | u128::from(NEXT_ID.fetch_add(1, Ordering::Relaxed))
    );
    let child = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "receipt_fixture_child"])
        .env(SUFFIX_ENV, &suffix)
        .env(MODE_ENV, mode)
        .stdin(Stdio::null())
        .spawn()
        .unwrap();
    (suffix, ChildFixture(child))
}

async fn exited(fixture: &mut ChildFixture) -> std::process::ExitStatus {
    timeout(Duration::from_secs(12), async {
        loop {
            if let Some(status) = fixture.0.try_wait().unwrap() {
                return status;
            }
            sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("fixture child did not exit")
}

#[tokio::test]
async fn receipt_fixture_child() {
    let Ok(suffix) = std::env::var(SUFFIX_ENV) else {
        return;
    };
    let mode = std::env::var(MODE_ENV).unwrap();
    if mode == "never-listen" {
        sleep(Duration::from_secs(10)).await;
        return;
    }
    if mode == "exit-before-connect" {
        return;
    }

    let mut server = bind_current_logon(&suffix).unwrap();
    timeout(Duration::from_secs(10), async {
        server.connect().await.unwrap();
        let mut reader = BufReader::new(&mut server);
        let mut bytes = Vec::new();
        assert_ne!(reader.read_until(b'\n', &mut bytes).await.unwrap(), 0);
        assert_eq!(bytes.pop(), Some(b'\n'));
        assert_eq!(bytes, REQUEST);
        if mode == "exit-after-receipt" {
            // The request was consumed, but no receipt was sent.
            std::process::exit(17);
        }
        if mode == "withhold-receipt" {
            // Once the client times out, this connection closes. No bytes for
            // a second request may be sent, either here or to a new instance.
            let mut extra = Vec::new();
            match reader.read_until(b'\n', &mut extra).await {
                Ok(0) => {}
                Err(error) if error.kind() == ErrorKind::BrokenPipe => {}
                result => panic!("expected closed pipe, got {result:?}, {extra:?}"),
            };
            drop(reader);
            server.disconnect().unwrap();
            assert!(
                timeout(Duration::from_millis(200), server.connect())
                    .await
                    .is_err(),
                "a second connection appeared after an uncertain receipt"
            );
        } else if mode == "disconnect-after-receipt" {
            drop(reader);
            server.disconnect().unwrap();
            assert!(
                timeout(Duration::from_millis(200), server.connect())
                    .await
                    .is_err(),
                "a second connection appeared after disconnect"
            );
        } else {
            panic!("unexpected fixture mode: {mode}");
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn exit_before_connect_is_not_sent() {
    let (suffix, mut child) = spawn("exit-before-connect");
    assert!(exited(&mut child).await.success());
    let time = Instant::now() + Duration::from_secs(2);
    let got = request_from_child(&suffix, &mut child.0, REQUEST, time).await;
    assert!(
        matches!(got, Err(LocalRequestError::NotSent(ref e)) if e.kind() == ErrorKind::ConnectionAborted),
        "{got:?}"
    );
}

#[tokio::test]
async fn deadline_before_connect_is_not_sent() {
    let (suffix, mut child) = spawn("never-listen");
    let time = Instant::now() + Duration::from_millis(150);
    let got = request_from_child(&suffix, &mut child.0, REQUEST, time).await;
    assert!(
        matches!(got, Err(LocalRequestError::NotSent(ref e)) if e.kind() == ErrorKind::TimedOut),
        "{got:?}"
    );
}

#[tokio::test]
async fn deadline_after_send_is_unknown_and_connection_is_not_replayed() {
    let (suffix, mut child) = spawn("withhold-receipt");
    let time = Instant::now() + Duration::from_secs(4);
    let got = request_from_child(&suffix, &mut child.0, REQUEST, time).await;
    assert!(
        matches!(got, Err(LocalRequestError::ReceiptUnknown(ref e)) if e.kind() == ErrorKind::TimedOut),
        "{got:?}"
    );
    assert!(exited(&mut child).await.success());
}

#[tokio::test]
async fn disconnect_after_send_is_unknown_and_connection_is_not_replayed() {
    let (suffix, mut child) = spawn("disconnect-after-receipt");
    let time = Instant::now() + Duration::from_secs(4);
    let got = request_from_child(&suffix, &mut child.0, REQUEST, time).await;
    assert!(
        matches!(got, Err(LocalRequestError::ReceiptUnknown(_))),
        "{got:?}"
    );
    assert!(exited(&mut child).await.success());
}

#[tokio::test]
async fn worker_exit_after_receiving_request_is_unknown() {
    let (suffix, mut child) = spawn("exit-after-receipt");
    let time = Instant::now() + Duration::from_secs(4);
    let got = request_from_child(&suffix, &mut child.0, REQUEST, time).await;
    assert!(
        matches!(got, Err(LocalRequestError::ReceiptUnknown(_))),
        "{got:?}"
    );
    assert_eq!(exited(&mut child).await.code(), Some(17));
}
