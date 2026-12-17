# Duya Kernel inference ingress · first production integration milestone

The shared Runtime can now be invoked by a real, authenticated Harness through Kernel. The ingress is **explicitly mounted by the trusted local Host**, not exposed by the renderer or enabled automatically by normal startup. Generation and persistent Realtime are wired in this slice; no Action execution or automatic Dexter placement. No raw input/output device is needed.

## Trust and routing

- Protected Kernel admin Unix socket and same effective UID are the existing local administration trust boundary. The dedicated Host socket only accepts Kernel-directed reverse calls after its one registration; Kernel only accepts replies on that very connection. Neither WebSocket/renderer control nor Harness connections can mount/reply to this route. An unsandboxed process with the trusted local admin identity/access is outside this boundary, as it already controls Kernel grants. This is not remote or cross-user Host attestation.
- Scope is reserved to `/ext/model-inference/` plus each configured exact reviewed-route hash. A generic mount cannot claim the namespace. The route only accepts `open_model_inference`, non-streaming Kernel call framing, and read-only Kernel resource descriptors. Do not grant the resource to sandboxed actors automatically.
- Kernel derives Actor ID + authenticated epoch from the actual Harness invocation, snapshots and rechecks cancellation generation, and checks its grant. Host separately requires one exact live grant on the registered route (not old `complete`); overlapping wildcard or ambiguous exact grants fail closed. Distinct reviewed routes can coexist for Hybrid. Session IDs alone confer no authority: every operation rechecks actor, epoch, cancel generation, route, and Host lease freshness. Authorization failures return generic errors without credential/endpoint contents.
- The Host owns sessions, credential access, and provider state. Owner disconnect unregisters the namespace and closes every session. Grant revoke, Actor cancel/epoch changes, or process disconnect close or fence leases; the existing Host grant/watch freshness monitor is still the out-of-band safety net. Kernel request cancellation is forwarded, including abandoned Rust futures and late open completions. Nothing retries provider calls.
- Bounded transport: per-owner up to 32 concurrent control messages, 16 long-lived sessions, 512 KiB per JSON frame and 30 seconds per reverse call. Each Realtime session admits one pending input and one upstream output wait. Idle reads return in about 750 ms without spawning duplicate upstream reads. Sessions idle for 120 seconds are closed. This bounded JSON path establishes correct governance; it is not a claim of real-rate video performance or the eventual direct data plane.

## Harness contract

On the exact selected resource, call action `open_model_inference` via the existing authenticated Harness SDK. No new Actor ID, endpoint or credential fields are accepted in the request. Read the SDK's reply `output`.

- Realtime: `{op:"open",instructions?,tools?}` → `{session_id,capabilities}`.
- `{op:"send",session_id,input}`, `{op:"tool_responses",session_id,responses}`, `{op:"close",session_id}` → `{ok:true}`. Binary inputs are base64 (under the per-frame limits); this mechanism never executes tool calls itself.
- `{op:"read",session_id}` → `{done,event?}`. An idle reply has `done:false` and no event.
- Generation: `{op:"generate",request}` → direct `{type:"result",result}` or `{type:"cancelled"}`. This first wire slice accepts text messages with optional explicit system prompt and maxTokens; existing Kernel complete API and Coding continue unchanged.

## Verification

```sh
cargo build -j1 --manifest-path kernel/Cargo.toml -p kerneld --bin duya-kerneld
npm run -w @duya/client build
node kernel/scripts/run-model-inference-ingress-e2e.mjs
```

Actual Fedora Kernel in sandbox enforce, actual authenticated Harness processes, actual local Host reverse connection, Runtime + synthetic Generation/Realtime. Covered independent route and duplicate ambiguity, wrong caller, stale handle after Actor epoch change, renderer/Harness/ordinary client registration denial, unauthorized or spoofed request fields, idle-read deduplication, cancellation before open completes, real revocation, and owner disconnect. No external provider or desktop session was used.
