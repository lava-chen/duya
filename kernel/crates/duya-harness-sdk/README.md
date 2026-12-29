# duya-harness-sdk

Async Rust Harness SDK for connecting to `duya-kerneld` over Unix domain sockets using the canonical `duya-protocol` NDJSON wire protocol.

This crate has **zero** dependency on kernel runtime internals (`kernel-core`, `kernel-host`, `kernel-drivers`, or `kernel-storage-sqlite`).

## Installation

```bash
cargo add duya-harness-sdk
```

## Quick Start

```rust
use duya_harness_sdk::{
    HarnessConnection, TurnTracker, deterministic_idempotency_key,
    duya_protocol::{CommitRequest, InvokeRequest, OnTrapMode},
};
use serde_json::json;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let conn = HarnessConnection::connect_from_env().await?;
    let boot = conn.bootstrap().await?;
    let mut turn = TurnTracker::new(boot.checkpoint.map(|c| c.cp_seq).unwrap_or(0));

    if let Some(msg) = conn.receive(30_000).await? {
        turn.ack_message(&msg);
        let args = json!({ "path": "README.md" });
        let key = deterministic_idempotency_key("fs", "read", &args, Some("turn-1"));

        let _reply = conn
            .invoke_streaming(
                InvokeRequest {
                    resource: "fs".into(),
                    action: "read".into(),
                    args,
                    idempotency_key: Some(key),
                    side_effect: Some(false),
                    budget_estimate: None,
                    stream: true,
                    on_trap: OnTrapMode::Wait,
                    timeout_ms: Some(30_000),
                },
                |chunk, index| println!("delta {index}: {chunk}"),
            )
            .await?;

        let committed = conn
            .commit(CommitRequest {
                expected_checkpoint_seq: turn.checkpoint_seq(),
                control_state: None,
                append_entries: Vec::new(),
                head_entry_id: None,
                base_entry_id: None,
                acked_seqs: turn.take_acked_seqs(),
                events: Vec::new(),
                terminal: false,
                terminal_result: None,
            })
            .await?;
        turn.advance_checkpoint(committed.cp_seq);
    }

    conn.close().await;
    Ok(())
}
```

## Safety Helpers

- `TurnTracker`: records `expected_checkpoint_seq` and the exact `BTreeSet` of acknowledged inbound `ChannelSeq` numbers so skipped or interleaved steer messages are never acknowledged by accident.
- `deterministic_idempotency_key(resource, action, &args, scope)`: recursively sorts JSON object keys and returns a SHA-256 hex digest (optionally prefixed with `"{scope}:"`).

## Error Handling & Cancellation

- `err.is_lease_lost()`: returns `true` for `STALE_EPOCH` or `LEASE_EXPIRED`. When observed on any call or background heartbeat, the SDK cancels `conn.lease_lost_token()` and stops heartbeating automatically.
- `err.is_retryable()`: forwards the kernel's `KernelError.retryable` flag.
- Out-of-band `CANCEL` / `KILL` push signals cancel `conn.cancel_token()` without closing the socket. Call `conn.reset_cancel_token()` before starting the next turn.

## Compatibility

| `duya-harness-sdk` | `duya-protocol` | `duya-kerneld` |
| --- | --- | --- |
| `0.1.x` | `1` (`0.1.x`) | `0.1.x` |

See [docs/compatibility.md](https://github.com/lava-chen/duya/blob/master/docs/compatibility.md) for the full compatibility and feature-negotiation policy.
