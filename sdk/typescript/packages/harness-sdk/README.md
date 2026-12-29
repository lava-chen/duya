# `@duya-ai/harness-sdk`

Low-level TypeScript SDK for Duya Kernel harness processes. Connects over the Kernel Unix socket IPC channel to receive actor turns, commit state entries, invoke capabilities, and park cooperatively.

## Install

```bash
npm install @duya-ai/harness-sdk
```

Requires **Node.js 22+**.

## Compatibility

| `@duya-ai/harness-sdk` | `duya-kerneld` Protocol | Stability |
| --- | --- | --- |
| `0.1.0` | `"1"` (`"1"` / `"1.<minor>"`) | Core syscalls: Stable · Safety helpers & `actors.delegate`: Beta · `memory` subpaths: Experimental |

See the [Compatibility, Stability & Support Policy](https://github.com/lava-chen/duya/blob/master/docs/compatibility.md) for full details.

## Quick start

```ts
import {
  connectHarness,
  createDeterministicIdempotencyKey,
  createTurnTracker,
  isLeaseLostError,
  reconcileOnBootstrap,
} from "@duya-ai/harness-sdk";

const kernel = await connectHarness();
kernel.onLeaseLost(() => process.exit(0));

const { bootstrap } = await reconcileOnBootstrap(kernel, async (effect, conn) => {
  await conn.resolveEffect({
    idempotencyKey: effect.idempotency_key,
    resolution: "abandoned",
    evidence: { reason: "example_startup_reconcile" },
  });
});
const turn = createTurnTracker(bootstrap.checkpoint?.cp_seq ?? 0);

const msg = await kernel.receive({ timeoutMs: 30_000 });
if (msg) {
  turn.ack(msg);
  try {
    const args = { path: "/workspace/out.txt", data: "ok" };
    const key = createDeterministicIdempotencyKey("/fs", "write", args, `${kernel.actorId}:${msg.seq}`);
    await kernel.invoke("/fs", "write", args, {
      idempotencyKey: key,
      sideEffect: true,
      signal: kernel.abortSignal,
    });
    await turn.commit(kernel, { controlState: { lastSeq: msg.seq } });
  } catch (err) {
    if (isLeaseLostError(err) || kernel.leaseLost) process.exit(0);
    if (!kernel.abortSignal.aborted) throw err;
    kernel.resetAbortSignal();
  }
}

await turn.park(kernel);
await kernel.close();
```

### Run locally in one command

From the monorepo root, launch your harness against a temporary `duya-kerneld`:

```bash
npm run dev:harness -- --cmd node --arg <path-to-harness-entry> --prompt "Hello"
```

## Safety helpers

Prefer the SDK helpers over hand-tracking `acked_seqs`, `expected_checkpoint_seq`, or ad-hoc idempotency keys:

- `createTurnTracker(initialCheckpointSeq)`: tracks `checkpointSeq` and exact consumed message `seq` values via `ack(messageOrSeq)`, injecting `expectedCheckpointSeq` and sorted `ackedSeqs` in `turn.commit(conn, input)` and `turn.park(conn, input)`.
- `reconcileOnBootstrap(conn, handler)`: runs `bootstrap()`, awaits `handler(effect, conn)` for each unresolved `UNKNOWN` effect, and returns `{ bootstrap, reconciledCount, results }`.
- `createDeterministicIdempotencyKey(resource, action, args, scope?)`: derives a stable canonical-JSON SHA-256 `idempotency_key` for retries so replays reuse the same ledger entry instead of duplicating side effects.
- `isLeaseLostError(error)`: checks whether an error indicates loss of lease authority (`STALE_EPOCH` or `LEASE_EXPIRED`).

## Lease-loss and `CANCEL` handling

- **Lease loss**: Register `kernel.onLeaseLost(handler)` or check `kernel.leaseLost` and `isLeaseLostError(err)`. When the lease is lost, another incarnation owns the actor—stop issuing syscalls and exit immediately.
- **Cooperative `CANCEL`**: `kernel.abortSignal` fires on `Push(CANCEL)` (and `onSignal` exposes raw signal frames). Pass `signal: kernel.abortSignal` to `invoke()`, abort the current turn, keep the process alive, and call `kernel.resetAbortSignal()` before the next turn. Never call `process.exit()` on `CANCEL` or the supervisor will count it as a crash.

## Actor primitives

Use the public `actors` namespace for child lifecycle operations:

- `actors.spawn(request)` and `actors.send(request)` accept durable idempotency keys.
  An optional retry configuration applies to the same request and key.
- `actors.delegate(slot, input)` delegates work to a bound harness contract slot from `bootstrap().contract_slots` with attenuated mounts and grants.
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

## Error handling quick reference

| Code / Signal | Meaning | Recommended action |
| --- | --- | --- |
| `STALE_EPOCH` | Another lease epoch owns this actor | Exit immediately via `onLeaseLost` / `isLeaseLostError` |
| `LEASE_EXPIRED` | Lease TTL expired before heartbeat | Exit immediately; do not commit |
| `EFFECT_UNKNOWN` | Side effect outcome unknown after crash | Do **not** retry with a new key; call `recoverEffect()` / `resolveEffect()` with evidence |
| `CANCEL` / `CANCELLED` | Cooperative cancellation signal | Abort the turn via `abortSignal`, stay alive, call `resetAbortSignal()` |
| `retryable: true` | Transient RPC/driver failure | Use `retryProtocolOperation()` with `"read"` or the **same** `{ idempotencyKey }` |

## License

MIT — see [LICENSE](https://github.com/lava-chen/duya/blob/master/LICENSE).
