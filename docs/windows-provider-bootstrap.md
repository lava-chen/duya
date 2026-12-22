# Windows provider bridge bootstrap

The bootstrap is an internal native transport component. The current
`packages/client/src/host/providers.ts` launches a detached Node worker and
registers a Unix socket. It is intentionally unchanged: switching that code to
a raw Windows pipe string would not preserve the expected-process boundary.

1. A trusted native host chooses the executable and starts it with private
   piped stdin. It retains the actual child process handle, generates a fresh
   128-bit suffix using the Windows system RNG, and duplicates a restricted
   handle for **itself** into that exact child process.
2. The binary requires pipe-backed inherited stdin and receives the suffix
   and the child-local handle on that pipe; a file or console is rejected. It never opens a PID claimed by argv, environments, a manifest,
   Provider registrations, or an IPC request. It reserves one non-remote,
   logon-restricted named-pipe instance.
3. The owner checks the server's reported process against the live child.
   The bridge checks the reported client against its retained live owner
   process handle before handing the stream to application code. An identity
   mismatch closes the peer; TCP is not a fallback. A pending accept also
   watches the real owner handle so a dead launcher cannot leave it indefinitely
   pending. The operation still
   needs the Kernel's usual provider binding and actor authorization.
4. Failed parent-side bootstrap shuts down the owned child, releasing the
   transferred handle. A new launch gets a different suffix. One deadline for
   the client exchange still distinguishes pre-write failure from a missing
   receipt after a possible side effect.

The Windows host adapter starts a host-selected native command and demands an
authenticated, correlated `provider.bridge.health` reply with
`{"protocol_version":1}` before mounting an exact managed model descriptor.
It holds and supervises the real child, canceling the mount on either child or
host exit. Lock acquisition and the one-shot exchange share a deadline. After
dispatch could have written, abnormal termination cannot trigger a replay.

The Windows-only `duya-model-provider-bridge` entrypoint consumes bootstrap,
spawns an owned Node worker on inherited stdin/stdout, and forwards only
health or nonstreaming `provider.invoke` frames. The worker uses the same
completion dispatcher as the Unix socket, including required-endpoint pinning,
credential resolution and usage receipts. It does not open a local TCP listener.
If the owner or worker disconnects after dispatch, the bridge exits instead
of forwarding the next call over a possibly stale connection.

Packaging and activation are separate. The Windows diagnostic workflow builds
`duya-kerneld.exe` and `duya-model-provider-bridge.exe` in one fresh target
directory from the exact checked-out commit on each architecture. The native
receipt hashes those two binaries and is checked before staging. Desktop ships
both in `resources/bin` with native Node and its license plus a standalone worker
outside Electron's ASAR. CLI ships the executables and Node/license under
`runtime/`; its worker comes from the copied `@duya/client` distribution. Both
produce a runtime receipt with file sizes, SHA-256, architecture and source
commit. Desktop compares packaged bytes with staging; the CLI native preflight
checks the installed files against the package receipt. These receipts record
trusted CI provenance and byte parity, not code signing or native runtime
success.

The platform launcher still must explicitly start the trusted helper and install
the verified adapter in the daemon. No Windows model route is automatically
enabled. Forced termination should be exercised natively to confirm the Node
worker exits after its inherited pipes close; no Job Object cleanup guarantee
is claimed. Do not interpret correct staging as native activation.

## Native acceptance prerequisites

On **each** Windows architecture, run the IPC crate tests on Windows (not
only cross-checking types), including `spawned_bridge_validates_owner_and_child`.
Verify the expected live parent and child exchange bytes and exit; reject a
second same-logon process, a stale or terminated process, and a remote peer.
Then exercise the actual daemon/bridge/worker chain with an authorized
configured model. Include deadline/no-bytes-before-admission, after-write
unknown receipt, rotation after child exit, resource cleanup, and no replay.

A native integration test is available once the bundled Node worker and a
local synthetic model endpoint are prepared. Set `DUYA_TEST_NODE_BIN`,
`DUYA_TEST_MODEL_WORKER_JS`, `DUYA_PROVIDER_CONFIG_JSON` (an OpenAI-compatible
fixture model profile), `DUYA_TEST_WINDOWS_MODEL_ENDPOINT`, and optionally
`DUYA_TEST_WINDOWS_MODEL_PROFILE` (default `local`). With those fixture inputs:

```powershell
cargo test --locked -p kernel-local-ipc --test windows_model_provider_worker -- --ignored
```

This checks the actual bridge and worker, but not yet installed daemon,
Desktop or CLI. Never pass real provider secrets to this native fixture.
