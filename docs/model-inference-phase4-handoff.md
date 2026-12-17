# Duya Model Inference — Phase 4 Handoff

**Host-side integration and fixtures are delivered. Production launch is not accepted.** This phase does not migrate Live to the new path, issue desktop input, or extend the Rust Kernel. A protocol fixture does not establish provider availability or real model quality.

## Regression isolation

- Skill inventory failure reproduces on unmodified HEAD `7d6d8be2d` and a separately constructed Phase-3-only control. Production intentionally searches both `.duya/skills` and `.agents/skills`; the old path-insensitive fixture falsely reports a skill in both roots. Correct handling is path-accurate discovery and precedence coverage rather than replacing the asserted read count.
- Desktop provider test was not in HEAD. Running the same desktop test and provider executable with an independently built HEAD Kernel passes; switching only to the parallel team's Kernel reproduces `UNKNOWN`. That Kernel changes the semantics after a side-effecting provider request has been dispatched but its receipt is lost. This is not introduced by Phase 3. Acceptance must separately distinguish failure before dispatch from indeterminate completion after dispatch and check that the latter is not replayed.

## Production identity and route

The required boundary is trusted Actor context → reviewed route and exact Kernel grant generation → Trusted Host lease → typed ModelRuntime route → fixed provider. No caller-supplied Actor ID, account, destination, or grant generation may stand in for that trusted context. Registration is not authorization; the legacy `complete` grant does not grant any typed capability.

## Implemented and independently exercised

- Generation uses the existing `complete()` adapters with a pinned route and a separate typed grant. The Host session is scoped by a process-local, non-serializable caller handle, not a request field. Local network SSE tested aggregate and streaming outputs, abandoned buffer, cancellation/revocation, account/model mismatch, redirects and wrong Actor. Two independent root runs on the same machine: 25.09–25.78 ms aggregate, 2.20–2.93 ms first delta, 3.17–5.59 ms external revoke to mock HTTP peer closure. These numbers include fixture setup and are not an upstream provider latency benchmark.
- Realtime and Decisions use the existing ModelRuntime and vendor codecs. The actual Kernel integration test substitutes only the provider WebSocket and HTTP transports; verifies destination/header/model binding, legacy/wrong-Actor grant rejection, socket closure on revoke, late output suppression, and no replay. Gemini tool execution and delivery preferences translate at the adapter boundary; unsupported tool requests on the OpenAI route reject before connect. The Live shim only translates existing declarations; it is not a migration.
- OpenAI contributes only sparse values from unique response IDs. Response counts accumulate as partial observations, not final session settlement; missing values are not guessed. Gemini fields without verified identity/scope remain separate observations and are not summed. Decisions currently records locally observed wall time, not provider token/cost. The lease fences late outputs across cancellation/disconnect and the ledger retains incomplete runs.
- Dexter Action now has an explicit trusted Host registration and a reusable local prediction transport sharing the pinned MessagePack implementation. Its reviewed route must match a fixed numeric-loopback endpoint; the provider key does not enter the caller payload. Phase 4 tests actual Kernel grant/revoke through a second control connection and actual localhost WebSocket against fixtures. One observation and one receive are outstanding at most, output is fenced by frame/episode/age, and a reset or revoke invalidates pending actions without replay. Provider bytes are rejected above the configured decode limit, but the Node WebSocket message arrives before the JavaScript size check; this is not a hardened client for an untrusted provider. There are no calls to screen capture or input execution.
- The positive identity boundary is same-process trusted composition, not a deployed Harness service. A real authenticated Harness `hello` and allow grant proved that a `current_connection` provider can register but returns `DRIVER_ERROR: CurrentConnection provider has no active reverse dispatcher` when invoked. The Unix-socket alternative does not attest its Kernel peer to the Host under all supported deployment modes. No default mount, raw Actor ID RPC or permission bypass was added. External persistent-session revoke uses Kernel journal plus bounded freshness polling rather than a native atomic Kernel-to-data-plane revocation primitive. Complete details: [Generation and caller boundary](model-inference-phase4-generation.md).
- The two regression repairs passed with the actual parallel Kernel: 10/10 across the focused regression and Phase 3 files. Before dispatch, a missing socket remains `FAILED`; after a witnessed dispatch, lost reply becomes `UNKNOWN` and is not executed twice for the same idempotency key. No Rust source was modified in Phase 4.

## Realtime provider protocol references

- [Google Live WebSocket reference](https://aistudio.google.com/api-reference/live#LiveUsageMetadata).
- [OpenAI Realtime server events](https://developers.openai.com/api/reference/resources/realtime/server-events#response-done). A terminal response is not a terminal session.
- [Pinned Dexter protocol and model implementation](https://github.com/Steelman-Labs/dexter/tree/d0599e341ebfc1e4327d3c1020105bc5c9c7f20e/src). Model artifact and driver verification must be reported separately from a MessagePack exchange.

## Real service and machine acceptance

| Provider or gate | Verifiable outcome |
| --- | --- |
| Generation | Real Kernel and actual local HTTP/SSE, synthetic remote response. No first-party paid call. |
| Gemini Live | Actual adapter over an intercepted WSS transport. No approved first-party API key in the default local configuration; real service not called. |
| OpenAI Realtime | Actual adapter over an intercepted WSS transport; same credential gap as Decisions. No real provider call. |
| OpenAI Decisions | Actual adapter over an intercepted HTTP transport; no approved first-party API key and no real provider call. |
| Dexter | Phase 4 prediction-only Host route with real Kernel and loopback protocol fixture, plus a separate GPU launcher; actual model launch blocked by resource guard, not by a successful model load or a CUDA error. Independent preflight: 3,112 MiB system memory available, 12,347 MiB GPU memory free on an RTX 5060 Ti; swap nearly exhausted. The probe's guard is 10,240 MiB available system RAM and 8,192 MiB free VRAM, not an official model minimum. Official checkpoint file is 4.43 GB and the pinned loader initializes on CPU before moving to CUDA. Predictions, model latency, and peak VRAM are all unmeasured. See [Dexter probe and reproducible commands](../packages/ai/src/testing/dexter/README.md). |
| Native durable session revocation | Local guarded transport closes; provider work already admitted can only be canceled per provider capabilities, not guaranteed to stop server-side. Native Kernel route/session ownership/revocation is not available as an atomic contract on the existing process boundary. |

## Acceptance and limits

Track four tiers separately: source/type and mock protocol tests; actual Kernel + Host integration; actual external/local model inference; latency/resource measurements. The default Fedora Duya account store and common provider-key environment variables contain no verified first-party Gemini or OpenAI API key. Do not use consumer OAuth for provider tests, publish credentials, or mark a skipped call as verified.

## Verification ledger and reproduction

- AI and Client package builds, Live typecheck, architecture and SDK boundary checks, and whitespace check passed.
- Focused final suite: 345 passed, one skipped (66 files), including all AI and Client tests, Coding context, Live, and the opt-in actual Kernel Action test. Also ran the retained Phase 3 Kernel, socket-close and grant tests.
- Independently ran four Node loopback tests (Dexter URL/Bearer pinning and redirect refusal, canceled episode fencing, MessagePack and expired action chunks), two Phase 4 Kernel scripts, and the three-suite original regression set (10/10).
- A broad run covering Coding as well produced 831 passed, four failed, one skipped before the final Action fixture was enabled. All four failures reproduced from a clean archive of HEAD `7d6d8be2d`: stale review icon selector; two stale Coding boundary/manifest assertions; and an MCP hybrid fixture that requires approval but never supplies it. The hybrid failure was repeated on both checkouts. No Coding runtime or fixture was edited in Phase 4. Actual vendor service calls remain unverified.
- Local branch: `review/duya-functional-batches-20261216` in the Fedora primary checkout. Phase 4 changes are not committed or pushed. Existing parallel Rust changes were preserved and used only where the regression explicitly calls for the changed receipt semantics.

```bash
npm run -w @duya/ai build
npm run -w @duya/client build
npm run -w @duya/agent-live typecheck
npm run check
node kernel/scripts/run-model-inference-phase4-generation-e2e.mjs
node kernel/scripts/run-model-inference-phase4-native-e2e.mjs
node --test packages/ai/src/testing/dexter/{local-provider,real-smoke}.test.mjs
DUYA_TEST_ACTION_KERNEL="$PWD/kernel/target/debug/duya-kerneld" ./node_modules/.bin/vitest run packages/client/src/host/model-inference-action.test.ts --maxWorkers=1
```

## Directory convergence gate before production Live migration

The target is a dependency policy, not a mechanical directory move: `inference/*` owns contracts and depends only on shared core; `providers/*` implements those contracts and can use shared transport; `runtime/*` resolves and assembles explicitly registered providers. Catalog, auth and usage remain separate. Concrete authorization, credential injection, leases and lifecycle policy stay in `packages/client/src/host/`. Do not put any client/Host imports into `@duya/ai`.

| Current ownership on disk | Target convergence |
| --- | --- |
| `inference/{generation,realtime,decision,action}.ts`, shared public types under `realtime/types.ts` and `decisions/types.ts` | `inference/{generation,realtime,decision,action}/` owns provider-independent shapes; keep compatibility re-exports at current public entry points. Do not migrate vendor wire constants with those types. |
| `adapters/{openai,openai-responses,anthropic,google-vertex,...}.ts`, `realtime/{openai,gemini}.ts`, `decisions/openai.ts`, `action/dexter/` | Move canonical wire implementations to `providers/{openai,google,anthropic,dexter,...}/`; preserve separate adapters for other existing vendors and first-party vs compatible endpoints. Do not duplicate adapters to make two trees compile. |
| `runtime.ts` and `inference/registry.ts` | Split orchestration and registry implementation into `runtime/` only after dependencies are mapped. Typed tokens remain defined by their contracts. Keep existing `complete()` signatures and wire behavior. |
| `adapters/{sse,aws-eventstream}.ts`, root `schema.ts`, `errors.ts`, `usage.ts` | Move truly shared pieces to `transport/`, `core/`, and `usage/` when used at those boundaries; do not force a provider-specific codec into generic transport. Keep provider-specific fixtures close to adapters; put cross-provider suites in `testing/`. |

Acceptance: capture the import graph and current exports first; move one implementation at a time with compatibility re-exports (not forwarding logic or second transports); run package export/standalone checks, architecture enforcement, Coding/Generation parity, recorded first-party wire fixtures and the real Kernel receipts/revocation regressions. Run a real provider probe again on any route affected by a move before enabling that route in the first production Live rollout. An unverified provider stays disabled; fixtures alone do not lift that gate. The latest checks do not certify real provider calls, so this refactor and the Live production migration were not started within Phase 4.
