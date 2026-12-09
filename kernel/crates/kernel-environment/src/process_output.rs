//! Bounded shell output. Each stream keeps its own head and tail.
use std::{collections::VecDeque, time::Duration};

use duya_protocol::JsonValue;
use serde_json::json;
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    sync::mpsc,
    task::JoinHandle,
};
use tokio_util::sync::CancellationToken;

use crate::ProcessOutputObserver;

const HEAD: usize = 512;
const TAIL: usize = 3584;
const STREAM_PREVIEW_BYTES: u64 = 64 * 1024;
const PIPE_DRAIN: Duration = Duration::from_millis(250);

#[derive(Default)]
pub struct CapturedProcessOutput {
    pub text: String,
    pub omitted_bytes: u64,
    pub incomplete: bool,
}

/// Decode only complete scalars; a stream read may stop in the middle of one.
fn delta_text(pending: &mut Vec<u8>, chunk: &[u8]) -> String {
    let mut bytes = std::mem::take(pending);
    bytes.extend_from_slice(chunk);
    let mut rest = bytes.as_slice();
    let mut out = String::new();
    loop {
        match std::str::from_utf8(rest) {
            Ok(text) => {
                out.push_str(text);
                break;
            }
            Err(error) => {
                let (prefix, suffix) = rest.split_at(error.valid_up_to());
                out.push_str(std::str::from_utf8(prefix).expect("validated UTF-8 prefix"));
                if let Some(skip) = error.error_len() {
                    out.push('�');
                    rest = &suffix[skip..];
                } else {
                    pending.extend_from_slice(suffix);
                    break;
                }
            }
        }
    }
    out
}

pub async fn capture_pipe(
    pipe: Option<impl AsyncRead + Unpin>,
    stream: &'static str,
    delta: Option<mpsc::UnboundedSender<JsonValue>>,
    observe: Option<ProcessOutputObserver>,
    stop: CancellationToken,
) -> CapturedProcessOutput {
    let Some(mut pipe) = pipe else {
        return CapturedProcessOutput::default();
    };
    let mut head = Vec::new();
    let mut tail = VecDeque::new();
    let mut total = 0u64;
    let mut delta_pending = Vec::new();
    let mut buf = [0u8; 4096];
    let incomplete = loop {
        let read = tokio::select! {
            biased;
            _ = stop.cancelled() => break true,
            result = pipe.read(&mut buf) => result,
        };
        match read {
            Ok(0) => break false,
            Err(_) => break true,
            Ok(n) => {
                let chunk = &buf[..n];
                let delta_available = STREAM_PREVIEW_BYTES.saturating_sub(total) as usize;
                total = total.saturating_add(n as u64);
                if let Some(observe) = &observe {
                    observe(stream, chunk);
                }
                if let Some(tx) = &delta
                    && delta_available > 0
                {
                    let text = delta_text(&mut delta_pending, &chunk[..n.min(delta_available)]);
                    if !text.is_empty() {
                        let _ = tx.send(json!({ "stream": stream, "chunk": text }));
                    }
                }
                let take = (HEAD - head.len()).min(n);
                head.extend_from_slice(&chunk[..take]);
                tail.extend(&chunk[take..]);
                let excess = tail.len().saturating_sub(TAIL);
                tail.drain(..excess);
            }
        }
    };
    if let Some(tx) = &delta
        && !incomplete
        && total <= STREAM_PREVIEW_BYTES
        && !delta_pending.is_empty()
    {
        let _ =
            tx.send(json!({ "stream": stream, "chunk": String::from_utf8_lossy(&delta_pending) }));
    }
    if total <= (HEAD + TAIL) as u64 {
        head.extend(tail);
        return CapturedProcessOutput {
            text: String::from_utf8_lossy(&head).into_owned(),
            omitted_bytes: 0,
            incomplete,
        };
    }
    // If the byte boundary splits a UTF-8 scalar, omit the partial scalar.
    if let Err(err) = std::str::from_utf8(&head)
        && err.error_len().is_none()
    {
        head.truncate(err.valid_up_to());
    }
    while tail.front().is_some_and(|byte| byte & 0xc0 == 0x80) {
        tail.pop_front();
    }
    let omitted_bytes = total.saturating_sub((head.len() + tail.len()) as u64);
    let tail = tail.make_contiguous();
    CapturedProcessOutput {
        text: format!(
            "{}\n… [{omitted_bytes} bytes omitted] …\n{}",
            String::from_utf8_lossy(&head),
            String::from_utf8_lossy(tail)
        ),
        omitted_bytes,
        incomplete,
    }
}

/// A resolved exit status does not imply EOF: a descendant may still hold a pipe.
pub async fn drain_process_output(
    stdout: JoinHandle<CapturedProcessOutput>,
    stderr: JoinHandle<CapturedProcessOutput>,
    stop: CancellationToken,
) -> (CapturedProcessOutput, CapturedProcessOutput) {
    let output = async { tokio::join!(stdout, stderr) };
    tokio::pin!(output);
    let joined = tokio::select! {
        pair = &mut output => pair,
        _ = tokio::time::sleep(PIPE_DRAIN) => {
            stop.cancel();
            output.await
        },
    };
    let missing = |_| CapturedProcessOutput {
        incomplete: true,
        ..Default::default()
    };
    (
        joined.0.unwrap_or_else(missing),
        joined.1.unwrap_or_else(missing),
    )
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::process::Stdio;
    use tokio::process::Command;

    #[tokio::test]
    async fn capture_is_exact_at_4096_bytes_and_reports_measured_omissions_above() {
        for len in [4095, 4096, 4097, 65_537] {
            let input = vec![b'x'; len];
            let captured = capture_pipe(
                Some(input.as_slice()),
                "stdout",
                None,
                None,
                CancellationToken::new(),
            )
            .await;
            assert!(!captured.incomplete);
            assert_eq!(captured.omitted_bytes, len.saturating_sub(4096) as u64);
            if len <= 4096 {
                assert_eq!(captured.text.as_bytes(), input);
            } else {
                assert!(captured.text.starts_with(&"x".repeat(512)));
                assert!(captured.text.ends_with(&"x".repeat(3584)));
            }
        }
    }

    #[tokio::test]
    async fn stream_reassembles_utf8_across_actual_pipe_reads() {
        use tokio::io::AsyncWriteExt;
        let (read, mut write) = tokio::io::duplex(8);
        let (tx, mut rx) = mpsc::unbounded_channel();
        let capture = tokio::spawn(capture_pipe(
            Some(read),
            "stdout",
            Some(tx),
            None,
            CancellationToken::new(),
        ));
        let text = "界🙂";
        write.write_all(&[b'a', text.as_bytes()[0]]).await.unwrap();
        let first = rx.recv().await.unwrap();
        assert_eq!(first["chunk"], "a");
        write.write_all(&text.as_bytes()[1..]).await.unwrap();
        drop(write);
        let second = rx.recv().await.unwrap();
        assert_eq!(second["chunk"], text);
        assert_eq!(capture.await.unwrap().text, "a界🙂");
    }

    #[tokio::test]
    async fn exit_does_not_discard_short_delayed_output_or_wait_forever_for_pipe() {
        for (delay, expect_late) in [("0.04", true), ("1.0", false)] {
            let mut process = Command::new("/bin/sh")
                .args([
                    "-c",
                    &format!("printf 'early'; (sleep {delay}; printf 'late') & exit 17"),
                ])
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            let stop = CancellationToken::new();
            let stdout = tokio::spawn(capture_pipe(
                process.stdout.take(),
                "stdout",
                None,
                None,
                stop.clone(),
            ));
            let stderr = tokio::spawn(capture_pipe(
                process.stderr.take(),
                "stderr",
                None,
                None,
                stop.clone(),
            ));
            assert_eq!(process.wait().await.unwrap().code(), Some(17));
            let (out, err) = tokio::time::timeout(
                Duration::from_millis(700),
                drain_process_output(stdout, stderr, stop),
            )
            .await
            .unwrap();
            assert_eq!(out.text, if expect_late { "earlylate" } else { "early" });
            assert_eq!(out.incomplete, !expect_late);
            assert_eq!(err.incomplete, !expect_late);
        }
    }
}
