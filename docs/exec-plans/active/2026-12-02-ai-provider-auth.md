# AI provider, protocol and account architecture

Date: 2026-12-02. Status: first package-level implementation complete; product integration pending.

## Objective

`@duya/ai` owns reliable model API translation, provider policy, model metadata and model authentication protocols. Preserve protocol semantics across multi-turn tools and reasoning. Harness owns conversation orchestration and compaction; Client/Host owns account storage, login interaction and process lifecycle; Kernel owns routing, authorization and resource accounting.

Reference: local `/home/lavachen/Projects/pi/packages/ai` (Provider/Models, credential-store and provider-owned OAuth contracts), plus the user's supplied architecture proposal. The current product still uses the TypeScript Host. Kernel-native Client bootstrap exists alongside it; this work does not claim product migration is complete.

## Decisions

| Export | Contract | Environment |
| --- | --- | --- |
| `@duya/ai/schema` | Canonical model messages, deltas, account/profile metadata and error codes | Pure TypeScript |
| `@duya/ai/catalog` | Static model specifications and cost estimation | Pure TypeScript |
| `@duya/ai/auth` | Credentials, Host store interface, refresh coordinator, provider OAuth strategies | Web Crypto + fetch; Host use only |
| `@duya/ai` | Provider registry, protocol adapters, request dispatch | Host / Node / Edge |
| `@duya/ai/kernel` | UDS NDJSON bridge | Node only |

`/provider` remains an alias for current Client imports. Keep `/models/<profile>`: existing Harness calls and grants already use it. Renaming to `/ext/models` offers no functional benefit and requires a coordinated grant migration.

Provider identity and protocol family are separate. Builtins currently select `anthropic-messages` or `openai-chat`; `openai-responses` has an identifier and explicit adapter registration point but no implementation yet. Selecting an unimplemented family fails explicitly. Provider headers/body hooks contain vendor differences; adapters never branch on provider ID.

New `ModelProfile` contains provider/model/account references and an optional endpoint override. It contains no credentials. Legacy `ModelProfileConfig` remains accepted by the existing Client and UDS bridge while product migration proceeds. This is an explicit transition boundary, not completion of secret removal.

`AccountStore` is injected by Host. `modify` must serialize read-modify-write across processes, including refresh network calls; delete must serialize against modify. Runtime resolves credentials per call, so logout affects subsequent requests without restarting the provider. Account metadata is the only status response. The AI package supplies no disk store and does not choose an encryption key policy.

Refresh is coalesced per account in one Host. Store locking prevents duplicate refreshes across Hosts. Refresh starts within five minutes of expiry. A 401 before streaming may refresh/retry once; if the rejected token has already rotated, reuse the stored token. No replay after a delta has been emitted. Refresh failure preserves credentials; terminal invalid-grant classification and persisted needs_reauth transitions remain follow-up work. Caller cancellation currently reaches HTTP/login but does not cancel shared refresh work or interrupt the wait for its completion.

First real OAuth strategy: OpenRouter PKCE. Its authorization exchange issues an API key, not rotating refresh credentials; stored authType therefore becomes api_key. Do not present its tests as proof of a real rotating-token provider. Generic rotation and 401 behavior are separately covered with simulated credentials. Authorization uses Web Crypto S256, a per-login callback nonce and an injected interaction driver. Desktop/CLI must validate callback origin/path, supply their own loopback/manual-code UX and dispose listeners on cancellation.

Official contract: https://openrouter.ai/docs/guides/overview/auth/oauth and https://openrouter.ai/docs/api/api-reference/o-auth/exchange-auth-code-for-api-key . No provider login was performed during implementation.

UDS continues using canonical Kernel `DRIVER_ERROR`/`CANCELLED`; AI codes travel in `error.details.aiCode` and retry delays in `error.details.retryAfterMs`. Changing Kernel error enums requires a separate protocol change. Public descriptors include no credential. Unknown model profile IDs no longer silently fall back to the default account.

## Implemented in this change

- Public profile/account/error contracts and auth/catalog/kernel exports.
- Host runtime with provider registry, replaceable protocol adapters and provider hooks.
- OAuth login/status/logout through an injected account store; OpenRouter PKCE strategy.
- Single-flight refresh, serialized store contract, stale-token comparison and one 401 retry.
- Optional account-backed runtime dispatch in the UDS bridge alongside legacy profiles.
- Safe HTTP error envelopes and Retry-After; no raw upstream body in returned errors.
- Anthropic redacted thinking preservation alongside existing signatures and cache token usage.
- Reject invalid tool JSON instead of inventing `_raw` tool arguments.
- SSE CRLF parsing across arbitrary byte boundaries.

## Remaining implementation order and acceptance

1. **Protocol fidelity.** Add typed reasoning request options, streaming block identity, native refusals/content filters, image input, complete usage/cache pricing, explicit upstream error events and early-EOF detection. Implement Responses with encrypted reasoning/item replay. Test cross-provider replay compatibility and fail explicitly where opaque fields cannot be replayed. Current optional providerMeta is reserved; arbitrary metadata is not yet adapter-replayed.
2. **Host account ownership.** Implement one encrypted Host credential service used by Desktop and CLI/provider worker. Define OS keyring behavior and headless unlock policy. Add cross-process lock tests, abortable waits, logout/refresh races, invalid_grant transitions and model availability by account. Add a rotating-token OAuth provider (select OpenAI only after implementing its matching Responses endpoint). Encrypted storage policy needs an explicit product decision; never silently fall back to plaintext.
3. **Product login and migration.** Wire Desktop Main and CLI login/status/logout to the runtime; browser and TUI receive metadata only. Implement loopback and manual callback drivers. Device Code is enabled only for providers that support that grant, never used as an invented fallback. Migrate inline credentials transactionally to accounts; only remove plaintext after the encrypted write succeeds. Replace worker environment-serialized secret profiles with account references.
4. **Catalog and consumers.** Replace historical prefix pricing with provider-qualified exact model metadata. Merge static, discovered and user override layers. Add context/token estimates with provenance and uncertainty; restore/migrate current UI and Memory imports intentionally. Do not map removed clients to silent stubs. Correct ambiguous model prefixes (e.g. a specific model family matching a broader prefix) as part of catalog fidelity.
5. **Close the product path.** Harness consumes structured errors for compaction/login recovery. Inspect browser bundles for forbidden runtime imports; inspect Kernel registration and error snapshots for secrets. Exercise actual Desktop and CLI login plus a real provider turn with user participation. Separate deterministic simulated HTTP/UDS tests from interactive/live-account validation.

## Validation (2026-12-02)

- AI package tests: 14 passed, including actual local UDS transport with simulated upstream HTTP, PKCE exchange, 20 concurrent refresh calls, stale-token reuse, bounded 401 retry, failed-refresh preservation, logout, callback mismatch, thinking/signature/redacted-data replay and CRLF byte splitting.
- AI package `tsc --noEmit` and `tsc -b`: passed.
- Root `npm run typecheck`: attempted; blocked before compilation by invalid `apps/web/package.json` (`Expected double-quoted property name`, line 34). Other sessions are editing product manifests; no unrelated files were changed to bypass this failure.
- No real account login, charged model request, Desktop/TUI interactive acceptance or browser bundle audit has been performed.
