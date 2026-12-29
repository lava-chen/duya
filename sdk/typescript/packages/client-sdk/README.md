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

### App view transport (experimental, opt-in by the Host)

`@duya-ai/client-sdk/app` provides `createAppClient(window.duyaSessionPort)`
for a sandboxed HTML application. It does not connect to the Kernel or
require Node or Electron. For framework code, keep one client per view.
The Host must explicitly attach an authorized adapter; this is not a
public Desktop plugin-install or permission-grant mechanism.

- `create()` creates an Actor from the Host-selected template.
- `send(id, command, json)` submits one Host-allowlisted command.
  The Harness receives `{protocol: "duya.app/v1", command, data}`.
- `poll(id, after)` reads an ordered cursor page of Host-allowlisted
  `app.event` journal entries whose data is `{name, data}`.
  Pass the returned `next` cursor to the next call even for an empty page.
- `close()` releases listeners and fails outstanding view requests.

The port can operate only on its own created Actors and accepts one
in-flight request. Actor ownership for this slice is scoped to the port
lifetime; reload/resume and push subscriptions are not yet available.
Poll after each send or from a single completion-driven refresh loop.
The initial Host adapter grants no models, files or scheduler access.

The host currently consumes an admission from its own shared application
budget **before** spawning. The view acknowledges a returned Actor ID before
it can act on that Actor. On Host detach, acknowledgement timeout or failed
delivery, new unacknowledged Actors are terminated on a best-effort basis; the
Host must not silently replenish that admission if cleanup is uncertain.
Accepted durable Actors survive normal UI detach. They do not become
accessible to a new port until trusted resume and revocation are implemented.
An unconfirmed command is not automatically retried.

Opt-in Desktop adapters must supply an independently approved, exact artifact
ID/version/digest and SHA-256 of the delivered HTML. A missing or changed
approval does not activate the frame. The Host must spawn a version-pinned
Actor and verify its launcher again on every wake; a mutable Kernel template
name is not a version pin. The sandbox adapter deliberately has no generic
spawn fallback. Production issuance is unavailable until the Host has that
durable launcher contract; separate installations and signed approval do not
by themselves provide wake-time integrity.

## License

MIT — see [LICENSE](https://github.com/lava-chen/duya/blob/master/LICENSE).
