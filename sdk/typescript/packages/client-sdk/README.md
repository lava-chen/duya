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
