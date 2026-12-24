# `@duya-ai/client-sdk`

Low-level TypeScript client SDK for connecting to `duya-kerneld` over Unix domain socket (`@duya-ai/client-sdk`) or WebSocket (`@duya-ai/client-sdk/ws`).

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
