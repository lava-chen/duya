# `@duya-ai/harness-sdk`

Low-level TypeScript SDK for Duya Kernel harness processes. Connects over the Kernel stdio/IPC channel to receive actor turns, commit state entries, invoke capabilities, and park cooperatively.

## Actor primitives

Use the public actors namespace for child lifecycle operations.

- `actors.spawn(request)` and `actors.send(request)` accept durable idempotency keys.
  An optional retry configuration applies to the same request and key.
- `actors.wait({ childActorIds, mode, correlationId, park })` atomically commits
  the supplied checkpoint patch and returns `ready`, `parked`, or `interrupted`.
  Return from the current lease when parked. Reissue the wait with the recovered
  checkpoint and the same correlation ID on wake.
- `actors.list()` lists direct children. `actors.cancel({ child_actor_id, force })`
  requests a cooperative cancellation or forced termination. The Kernel checks
  lineage and capabilities for both.
- `actors.capabilities()` returns current grants. `filterGrantedTools()` applies
  resource and action precedence to declarations, including explicit denies and
  expiry. The Kernel checks argument-dependent constraints at invocation.

`queryUnresolvedEffects()` reads the Kernel ledger and `recoverEffect()` submits
an explicit evidence-backed decision. `createVirtualFsClient()` uses the
Actor's sandboxed `/fs` resource. `parkForTraps()` submits an all/any trap barrier.
