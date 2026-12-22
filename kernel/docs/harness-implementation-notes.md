## 12. API footguns

- **High-watermark ack drops messages**: pass only exact consumed `seq` values
  in `acked_seqs`, never `1..=maxSeqSeen`.
- **Unacked message before `park()`**: `try_park()` returns `parked: false` if
  any processed message was omitted from `acked_seqs`.
- **Stuffing history into `control_state`**: keep `control_state` to 1–4 KiB of
  pointers/flags; append growing history via `append_entries`.
- **Concurrent commits inside one harness**: serialize commits per actor or
  handle `CHECKPOINT_CONFLICT` using `expected_checkpoint_seq`.
- **Rewinding an active actor**: pause or park the actor first; `actors.rewind`
  rejects active leases.
- **Auto-retrying `EFFECT_UNKNOWN` with a fresh key**: risks duplicate side
  effects and leaks held budget reserve; reconcile via `resolve_effect` first.
- **Mutating args under a reused `idempotency_key`**: rejected with
  `EFFECT_CONFLICT` via `request_hash`.
- **Expecting fast-path reads in Journal**: `/fs` reads skip SQLite by design;
  emit explicit domain events in `commit()` if read-auditing is required.
- **`fs.write` CAS vs external host editors**: striped locking makes `IfMatch`
  linearizable across kernel actors, not against concurrent host editors; only
  `MustNotExist` (`O_CREAT|O_EXCL`) is external-process atomic.
- **Exiting on `CANCEL`**: `process.exit()` on `Push(CANCEL)` triggers
  `handle_crash` and burns `consecutive_failures`; abort the turn and stay alive.
- **Ignoring `STALE_EPOCH`/`LEASE_EXPIRED`**: exit immediately; another
  incarnation owns the actor. Prefer the SDK lease-loss helpers
  (`isLeaseLostError` / `onLeaseLost` / `leaseLost` in TypeScript).
- **Running untrusted code without verifying sandbox status**: inspect
  `kernel.health` (`sandbox_mode` and `sandbox_backend`) at runtime. Linux
  `bwrap` and macOS Seatbelt (`sandbox-exec`) backends are implemented; Windows
  OS sandboxing is not yet implemented (`Enforce` fails closed).
- **Opting into `--durability normal` in production**: sacrifices power-loss
  safety; keep default Group Commit `FULL`.
- **Manual blob deletion or refcounting**: rely solely on `blob_refs` + 24h
  Mark-and-Sweep GC.
- **Writing logs to protocol socket or protocol to `stdout`**: local harnesses
  speak strictly on `DUYA_KERNEL_SOCKET`; `stdout`/`stderr` are logs.
- **Hand-editing generated SDK types**: always regenerate via
  `npm run kernel:codegen` and verify with `npm run kernel:codegen:check` and
  `npm run protocol:compat:check`.

## SDK safety helpers

Use the built-in SDK helpers to avoid manual ack, checkpoint-sequence,
idempotency-key, and recovery mistakes:

- **TypeScript (`@duya-ai/harness-sdk`)**: `createTurnTracker`,
  `reconcileOnBootstrap`, `createDeterministicIdempotencyKey`,
  `isLeaseLostError` (see [TypeScript Harness SDK](../../sdk/typescript/packages/harness-sdk/README.md)).
- **Python (`duya_harness_sdk` / `duya-sdk`)**: `TurnScope`,
  `reconcile_on_bootstrap`, `deterministic_idempotency_key` (see
  [Python SDK](../../sdk/python/README.md)).
- **Rust (`duya-harness-sdk`)**: `TurnTracker`,
  `deterministic_idempotency_key` (see
  [Rust Harness SDK](../crates/duya-harness-sdk)).

See [docs/compatibility.md](../../docs/compatibility.md) for stability tiers and
platform sandbox support.

