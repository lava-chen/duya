# Windows managed model provider: native transport plan

The Windows local transport primitive and the current connection-scoped
reverse dispatcher are not proof that Windows can run a managed model provider.
The Unix provider remains unchanged. Windows rejects Unix-only endpoints and
never silently substitutes TCP or an unbound reverse dispatcher.

## Design boundary

1. The trusted launcher creates a fresh random suffix and spawns the trusted
   native local bridge, retaining its OS Child handle. The bridge is the process
   which owns the local pipe server; not an arbitrary pipe provided by a model
   profile, plugin, or input string.
2. A logon-restricted, non-remote pipe is only the first boundary. Before
   writing protocol data, the client verifies that the OS-reported pipe server
   PID matches that live Child. If the PID is wrong, fail immediately; even a
   same-logon listener is not trusted. Before accepting sensitive operations,
   the bridge must check the OS-reported client PID against a live process
   handle received from its trusted launcher. The IPC crate provides this
   pre-read check; the launcher and bridge do not yet pass or consume the
   handle in the managed route. Do not open a process based on a PID supplied
   by the request or expose an unauthenticated fallback. Close a rejected
   pipe without reading it; separately authorize each accepted operation.
3. Keep one monotonic deadline from pipe acquisition through receipt. Only
   not-yet-listening/busy connect attempts can be retried, without sending data.
   On invalid input or failed identity/connection before a write, report
   not-sent. An incomplete, oversized, missing or timed-out reply after a
   write attempt leaves the result unknown; do not retry. The one-shot
   primitive closes its stream; only a parsed, correlated, authorized response
   may count as a provider receipt in the router. No state is inferred from
   the existence of a pipe or a successful health response.
4. Keep the model binding to the configured endpoint and the existing durable
   side-effect rules. No routing change should allow a disconnect, replacement
   worker or failed admission to bypass existing authorization. The local
   one-shot primitive is not yet connected to this managed Provider path.

## Native acceptance tasks (each x64 and ARM64)

- Start genuine daemon and bridge binaries from the same commit; the OS
  reports the expected bridge child before bytes are transmitted. A wrong or
  stale process, a different logon, and an unauthenticated client must fail.
- One healthy request reaches the configured local model and returns a
  bounded correlated response. Check wrong endpoint/frame/response ID and
  permissions as separate negative cases.
- Bound waiting while a child is not ready, and when it accepts but never
  replies. Assert not-sent vs unknown at the appropriate boundary, release
  resources, and check the server observed at most one request.
- Kill the worker before connection, after request receipt, and after response.
  The owner-scoped binding is retired, stale connections cannot be reused,
  unknown side effects are not replayed, and a new authorized worker can serve.
- Capture exact commit, architecture, test outputs and expected denials. Linux
  in-memory transport tests and Windows cross-typechecks are prerequisites,
  not substitutes for the native acceptance run.
