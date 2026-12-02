# @duya/ai

Current design and acceptance boundaries: `docs/exec-plans/active/2026-12-02-ai-provider-auth.md`.

- `schema.ts` and `catalog/index.ts` are browser-safe, with no Node, credential storage, full builtin catalog data or runtime imports.
- Host-side preloaded catalog snapshots, discovery hooks and cache resolvers live under `catalog/` (`builtin.ts`, `data.generated.ts`, `cache.ts`, `discovery.ts`, `resolver.ts`) and are exported only from `@duya/ai`.
- Protocol adapters own wire translation; provider differences belong in runtime provider hooks.
- `auth/` defines provider login/refresh and the injected AccountStore interface. Persistent encryption and cross-process locks belong to Host.
- New ModelProfile values contain account references only. ModelProfileConfig is an explicit legacy transport configuration during product migration.
- `kernel-provider.ts` is the only Node UDS bridge; keep Kernel wire enums unchanged and use error.details for AI-specific errors.
- Preserve opaque reasoning and tool-call identities. Never invent successful tool arguments from malformed JSON.
- Do not include raw upstream response bodies, keys, account tokens or prompts in errors/logs.
- Tests are local/deterministic unless live-account validation is explicitly requested. Run this package's tests and root typecheck for implementation changes; report external blockers accurately.
