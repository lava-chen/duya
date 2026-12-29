# duya-sdk

Zero-dependency Python 3 (`>=3.9`) Harness SDK for `duya-kerneld` over Unix Domain Socket NDJSON.

## Installation

```bash
pip install duya-sdk==0.1.0
```

`duya-sdk` uses only the Python standard library and ships generated protocol types in `duya_harness_sdk.protocol_types`.

## Compatibility

| `duya-sdk` | `duya-kerneld` protocol | Python | Runtime dependencies |
| --- | --- | --- | --- |
| `0.1.0` | `"1"` | `>=3.9` | None (stdlib only) |

See [docs/compatibility.md](../../docs/compatibility.md) for the full cross-SDK compatibility matrix and deprecation policy.

## Quick Start (Minimal Harness)

When `duya-kerneld` spawns a harness actor it injects `DUYA_KERNEL_SOCKET`, `DUYA_ACTOR_ID`, and `DUYA_LEASE_TOKEN`.

```python
from duya_harness_sdk import (
    TurnScope,
    connect_harness,
    deterministic_idempotency_key,
    is_lease_lost_error,
    reconcile_on_bootstrap,
)

conn = connect_harness()
try:
    boot = reconcile_on_bootstrap(
        conn,
        lambda eff: conn.recover_effect(
            eff["idempotency_key"],
            "confirmed_not_executed",
            evidence={"reason": "verified_absent_on_restart"},
        ),
    )
    turn = TurnScope((boot.get("checkpoint") or {}).get("cp_seq", 0))
    while not conn.lease_lost_event.is_set():
        msg = conn.receive(timeout_ms=30_000)
        if msg is None:
            turn.park(conn, reason="idle")
            continue
        turn.mark_consumed(msg)
        key = deterministic_idempotency_key("/tools/echo", "run", msg["payload"])
        reply = conn.invoke("/tools/echo", "run", msg["payload"], idempotency_key=key)
        turn.commit(conn, events=[{"kind": "echoed", "payload": reply.get("output")}])
except Exception as err:
    if is_lease_lost_error(err):
        raise SystemExit(0)
    raise
finally:
    conn.close()
```

## Sub-Actors (`conn.actors`)

```python
child = conn.actors.spawn({
    "harness_template": "worker",
    "idempotency_key": "spawn-worker-1",
    "initial_message": {"task": "summarize"},
})
conn.actors.send({
    "target_actor_id": child["actor_id"],
    "idempotency_key": "msg-worker-1",
    "payload": {"hint": "be brief"},
})
children = conn.actors.list(status="ACTIVE")
grants = conn.actors.capabilities()
entries = conn.actors.entries(child["actor_id"], limit=50)
wait_res = conn.actors.wait(
    [child["actor_id"]],
    mode="all",
    correlation_id="wait-1",
    park={"expected_checkpoint_seq": turn.checkpoint_seq, "acked_seqs": turn.acked_seqs},
)
conn.actors.cancel(child["actor_id"], reason="no_longer_needed")
```

## Idempotency & Crash Recovery

- **`deterministic_idempotency_key(resource, action, args, scope=None)`** hashes canonical JSON (`sort_keys=True, separators=(",", ":")`) with SHA-256 so retries across crashes reuse the exact same key.
- **`reconcile_on_bootstrap(conn, resolver)`** calls `conn.bootstrap()` and invokes `resolver(effect)` for every entry in `unresolved_effects`.
- **`conn.recover_effect(...)`** enforces a valid resolution (`confirmed_settled`, `confirmed_not_executed`, or `abandoned`) and requires non-`None` `evidence` before calling `resolve_effect`.

## Error & Signal Handling

| Signal / Error Code | SDK Behavior | Recommended Action |
| --- | --- | --- |
| `STALE_EPOCH` | Sets `conn.lease_lost_event`, stops heartbeats immediately, invokes `on_lease_lost` listeners once, raises `KernelCallError`. | Exit cleanly without committing further state. Check with `is_lease_lost_error(err)`. |
| `LEASE_EXPIRED` | Same as `STALE_EPOCH`. | Stop work and let the kernel reschedule a new lease. |
| `CANCEL` / `KILL` push | Sets `conn.cancel_event` without closing the socket, invokes `on_signal` listeners. | Finish or abort in-flight work; call `conn.reset_cancel_event()` after handling `CANCEL`. |
| `EFFECT_UNKNOWN` | Returned as `KernelCallError` when side-effect outcome cannot be confirmed. | Do not blindly retry. Inspect external state and call `conn.recover_effect(..., evidence=...)`. |

## Regenerating Protocol Types

Protocol types in `duya_harness_sdk/protocol_types.py` are generated from `kernel/protocol/v1/schema.json`:

```bash
node scripts/generate-python-types.mjs
node scripts/generate-python-types.mjs --check
```

## Local Testing

Run the SDK unit tests directly with stdlib `unittest`:

```bash
python3 -m unittest discover -s sdk/python/tests -v
```

To test end-to-end against a real local `duya-kerneld` instance:

```bash
npm run dev:harness
```
