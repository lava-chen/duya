# `@duya-ai/client-sdk`

Low-level TypeScript client SDK for connecting to `duya-kerneld` over Unix domain socket (`@duya-ai/client-sdk`) or WebSocket (`@duya-ai/client-sdk/ws`).

## Install

```bash
npm install @duya-ai/client-sdk
```

Requires **Node.js 22+**. The `@duya-ai/client-sdk/ws` entrypoint is browser-safe and uses the runtime's global `WebSocket`.

## Compatibility

| `@duya-ai/client-sdk` | `duya-kerneld` Protocol | Stability |
| --- | --- | --- |
| `0.1.0` | `"1"` (`"1"` / `"1.<minor>"`) | Core client RPC: Stable · `@duya-ai/client-sdk/models`: Beta |

See the [Compatibility, Stability & Support Policy](https://github.com/lava-chen/duya/blob/master/docs/compatibility.md) for platform sandbox guarantees, stability tiers, and deprecation rules.

## Quick start (Unix socket & WebSocket)

```ts
import { connectClient, observeActor, readActorSnapshot } from "@duya-ai/client-sdk";
import { connectWsClient } from "@duya-ai/client-sdk/ws";

// Connect over Unix domain socket (local control plane)
const client = await connectClient("/path/to/kernel.sock");
// Or over WebSocket (browser or remote tunnel):
// const client = await connectWsClient("ws://127.0.0.1:7420/ws", { token: "..." });

const health = await client.health();
console.log({
  protocol: health.protocol_version,
  sandboxMode: health.sandbox_mode,
  sandboxBackend: health.sandbox_backend,
  capabilities: health.capabilities,
});

const { actors } = await client.actors.list({ limit: 1 });
if (actors.length > 0) {
  const actorId = actors[0].actor_id;
  const snapshot = await readActorSnapshot(client, actorId);
  const observation = await observeActor(client, actorId, {
    onEvent: (ev) => console.log("event", ev.seq, ev.kind),
    onTraps: (traps) => console.log("open traps", traps.length),
    onSyncError: (err) => console.error("sync error", err),
  }, { initial: snapshot });

  await observation.close();
}

client.close();
```

## Health & sandbox discovery

Call `client.health()` to verify daemon capabilities and active OS sandboxing before dispatching untrusted work:

- `protocol_version`: Active wire protocol version (e.g. `"1"`).
- `capabilities`: Advertised optional daemon feature flags.
- `durability_mode`: Storage durability setting (`full` by default).
- `sandbox_mode`: Active enforcement mode (`enforce`, `best_effort`, or `disabled`).
- `sandbox_backend`: Concrete backend in use on the host platform (e.g. Linux `bwrap`, macOS Seatbelt `sandbox-exec`, or fallback). Windows OS sandboxing is not yet implemented (`enforce` fails closed).

## Actor observation

`readActorSnapshot(client, actorId)` synchronizes the authoritative Actor record,
persisted entries and open traps. `observeActor()` delivers subsequent changes,
tracks the journal and entry cursors, and can resume after `reconnect(nextClient)`.
The caller supplies the connected UDS or WebSocket client for a replacement
endpoint. Close the observation with `close()` when it is no longer in use.

`client.actors.budget(actorId)` reads current limits, settled usage and reserved
usage. Use `client.actors.cancel()` for cooperative cancellation and
`client.actors.kill()` to terminate a subtree. `client.traps.approve()` and
`client.traps.deny()` accept an optional idempotency key that can be reused when
retrying a decision.

## Discover model capabilities

Use the trusted Host's catalog port to list models by inference interface. The
Desktop preload supplies this port at `window.duyaHost.modelCatalog`; other
hosts can expose their own `ModelCatalogPort`. The low-level UDS and WebSocket
clients do not provide catalog discovery on their own.

```ts
import { createModelCatalogClient } from "@duya-ai/client-sdk/models";

const client = createModelCatalogClient(window.duyaHost.modelCatalog);
const models = await client.models.list({
  interface: "decision",
  capabilities: { batch: true },
});
```

An identity is a provider/model pair. Its `interfaces` describe each supported
inference contract independently. `connections` describe locally configured
routes and whether the account's cached catalog actually lists the model. A
directory entry or a connected account is **not** a session grant, and listing
does not call vendors or run inference. An omitted price is unknown, not free.

## Error handling quick reference

| Code / Signal | Meaning | Recommended action |
| --- | --- | --- |
| `STALE_EPOCH` | Target lease epoch is no longer active | Refresh actor state via `client.actors.get()` or `readActorSnapshot()` |
| `LEASE_EXPIRED` | Actor lease lapsed before operation completed | Wait for scheduler recovery or inspect actor status |
| `EFFECT_UNKNOWN` | Mutation outcome is uncertain | Resolve explicitly via `client.effects.resolve()` before retrying |
| `CANCEL` / `CANCELLED` | Operation cancelled via `client.actors.cancel()` | Treat as cooperative abort, not a daemon crash |
| `retryable: true` | Transient control-plane or provider error | Retry only reads or operations reusing the **same** `idempotency_key` |

## License

MIT — see [LICENSE](https://github.com/lava-chen/duya/blob/master/LICENSE).
