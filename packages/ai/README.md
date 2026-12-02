# @duya/ai

Provider-aware model runtime and Kernel model bridge. Design and remaining product work: [implementation plan](../../docs/exec-plans/active/2026-12-02-ai-provider-auth.md).

| Import | Purpose |
| --- | --- |
| `@duya/ai/schema` | Browser-safe messages, profiles, catalog specs/capabilities, account metadata and error codes |
| `@duya/ai/catalog` | Browser-safe pure cost calculation, spec merge and index lookup helpers (`src/catalog/index.ts`) |
| `@duya/ai/auth` | Host credential-store contract, refresh coordination, OpenRouter PKCE and OpenAI Codex OAuth |
| `@duya/ai` | ModelRuntime, provider definitions, preloaded Host catalog (`src/catalog/`), discovery and adapters |
| `@duya/ai/kernel` | Node UDS provider exposing `/models/<profile>` |
| `@duya/ai/provider` | Existing alias of the Kernel bridge |

New model profiles reference an account; credentials live in a Host-supplied `AccountStore`. That store must encrypt persistent data and serialize mutations across Host processes. No persistent store is supplied by this package yet. Existing inline-key `ModelProfileConfig` callers remain transitional consumers.

`ModelRuntime.login` runs provider OAuth using an injected browser/callback interaction driver and stores the result. `status` returns metadata; `logout` deletes the account credential. OpenRouter uses S256 PKCE to mint a user-controlled API key. A rotating OAuth strategy can supply `refresh`; the runtime coalesces refresh per account and retries a pre-stream 401 once. Desktop and CLI login UX and encrypted store wiring remain pending.

Protocol adapters normalize content and usage, preserve Anthropic thinking signatures and redacted data, and stream text/thinking/tool argument deltas. Responses has a protocol identifier but no built-in adapter. Static pricing is incomplete and approximate. Image input, extended thinking request controls and complete refusal/overflow semantics remain planned work.

The AI package owns model transport and authentication semantics. Harness owns tools and conversation state; Client/Host owns persistence and process lifecycle; Kernel owns routing and permission checks. Do not import runtime/auth/kernel entry points in renderers or Harness.
