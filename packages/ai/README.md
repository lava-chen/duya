# @duya/ai

Provider-aware model runtime and Kernel model bridge.

| Import | Purpose |
| --- | --- |
| `@duya/ai/schema` | Browser-safe messages, profiles, catalog specs/capabilities, account metadata and error codes |
| `@duya/ai/usage` | Browser-safe prompt cache hit rate and token-weighted aggregates from normalized model usage |
| `@duya/ai/catalog` | Browser-safe pure cost calculation, spec merge and index lookup helpers (`src/catalog/index.ts`) |
| `@duya/ai/auth` | Host credential-store contract, refresh coordination, OpenRouter PKCE and OpenAI Codex OAuth |
| `@duya/ai` | ModelRuntime, provider definitions, preloaded Host catalog (`src/catalog/`), discovery and adapters |
| `@duya/ai/kernel` | Node UDS provider exposing `/models/<profile>` |
| `@duya/ai/provider` | Existing alias of the Kernel bridge |

New model profiles reference an account; credentials live in a Host-supplied `AccountStore`. That store must encrypt persistent data and serialize mutations across Host processes. No persistent store is supplied by this package yet. Existing inline-key `ModelProfileConfig` callers remain transitional consumers.

`ModelRuntime.login` runs provider OAuth using an injected browser/callback interaction driver and stores the result. `status` returns metadata; `logout` deletes the account credential. OpenRouter uses S256 PKCE to mint a user-controlled API key. A rotating OAuth strategy can supply `refresh`; the runtime coalesces refresh per account and retries a pre-stream 401 once. Desktop and CLI login UX and encrypted store wiring remain pending.

The built-in adapters cover Anthropic Messages, OpenAI Chat Completions, OpenAI Responses, Vertex Gemini GenerateContent, and Bedrock Converse. They normalize usage, stream text and tool arguments, and retain provider reasoning needed for subsequent turns. Image inputs accept HTTPS URLs or base64 data URLs where the selected provider supports them; local files must be resolved by the caller. `toolChoice`, `parallelToolCalls`, and per-tool `strict` configure tool use where supported by the selected model.

Responses accepts `providerOptions.reasoning`, `store`, `previousResponseId`, and `responsesTools` (native Responses tool definitions). Native output items are returned as `opaque` blocks for replay. Anthropic accepts `providerOptions.thinking`, `outputConfig`, and `anthropicVersion`; the default remains `2023-06-01`. Version `2026-10-21` rejects sampling parameters, so omit `temperature` when using it. Provider-specific options and native tools are subject to the upstream model's capabilities.

DeepSeek Chat accepts `providerOptions.thinking` and `reasoningEffort`. Its thinking blocks are tagged with their origin and replayed when tools are present; they are not forwarded to other providers.

Vertex profiles require `providerOptions.vertexProject` and `vertexLocation` and a Google Cloud OAuth access token as the account credential; the caller must refresh that token. These non-secret options can be supplied on a profile or request, with request options taking precedence. `vertexGenerationConfig` passes Gemini generation settings. Set `vertexStreamFunctionCallArguments` to enable the provider's preview streaming arguments; tool deltas are emitted once each call is complete. The Vertex adapter targets Google publisher Gemini models. Bedrock Converse uses a Bedrock API key and a regional `baseUrlOverride`; the default region is `us-east-1`. Its `bedrockAdditionalModelRequestFields` option passes model-specific settings. AWS SigV4 credentials are not yet supported. Static pricing is incomplete and approximate. Refusal, citation, and other provider-specific events do not all have dedicated normalized types.

The AI package owns model transport and authentication semantics. Harness owns tools and conversation state; Client/Host owns persistence and process lifecycle; Kernel owns routing and permission checks. Do not import runtime/auth/kernel entry points in renderers or Harness.

### Prompt cache metrics

`measurePromptCache(usage)` computes cache reads divided by uncached input plus cache reads and writes. It reports no rate for an omitted cache-read counter or a zero-token request; an explicit zero read counter is a measured 0%. `summarizePromptCache(requests)` combines only measured requests using their token totals, and reports coverage alongside the result. Neither helper estimates cache savings or changes how providers bill.
