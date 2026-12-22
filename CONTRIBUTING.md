# Contributing to Duya

Thanks for contributing to Duya!

## Prerequisites

- **Node.js** 22+ and **npm**
- **Rust** (stable toolchain with `clippy`, required only for `kernel/` changes)
- **Git**

## Setup

```bash
git clone https://github.com/lava-chen/duya.git
cd duya
npm ci
```

## Development

```bash
npm run -w @duya/desktop dev
npm run -w @duya/web build
npm run -w @duya/cli build
node apps/cli/bundle/cli.cjs tui

npm run typecheck          # Build workspace packages & typecheck
npx vitest run <path>      # Run targeted tests
npm test                   # Run full TS test suite

npm run kernel:check       # Rust clippy (-D warnings)
npm run kernel:test        # Rust workspace tests
npm run kernel:conformance # Build duya-kerneld & run P0/P1 E2E
```

## Workflow

- **Maintainers & local development**: Direct commits on `master` are allowed. Use a branch only when isolation is genuinely needed (e.g., large refactors or experiments).
- **External contributors**: Fork the repo, create a branch from `master`, and open a Pull Request.
- **Coding agents**: Follow [AGENTS.md](./AGENTS.md) (explicit-path staging, no destructive git commands, targeted verification).

## Coding Standards

- TypeScript strict mode; avoid `any`, narrow external data with `unknown` and schema validation (`zod`) at trust boundaries.
- Write code comments in English, focusing on *why* rather than *what*.
- Use each package's structured logger in production code (no `console.log/warn/error`; never log secrets or message bodies).
- Commit messages follow Conventional Commits (`feat|fix|refactor|docs|test|chore[(scope)]: <imperative lowercase summary>`, ≤72 chars).

## Compatibility & Breaking Changes

Before changing wire types, syscalls, error codes, or public SDK APIs, review the [Compatibility, Stability & Support Policy](./docs/compatibility.md):

- **Stability tiers**: Core v1 wire frames, core syscalls, and `KernelErrorCode` meanings are **Stable** (additive-only within protocol version `"1"`). Higher-level SDK helpers are **Beta**; `dreaming`/`memory` contracts are **Experimental**.
- **Codegen check**: Run `npm run kernel:codegen:check` to ensure `kernel/protocol/v1/schema.json` and generated TypeScript bindings match `kernel/crates/duya-protocol` (regenerate with `npm run kernel:codegen`).
- **Breaking-change gate**: Run `npm run protocol:compat:check` to compare the current schema against `kernel/protocol/v1/schema.baseline.json`. Do not break v1 compatibility or repurpose existing error codes.

## Before Submitting a PR

1. Run targeted tests for the packages you touched (`npx vitest run <path>` or `npm run kernel:test`).
2. Run `npm run typecheck` (for TS changes) or `npm run kernel:check` (for Rust changes).
3. If you touched `kernel/crates/duya-protocol`, run `npm run kernel:codegen:check` and `npm run protocol:compat:check`.
4. Keep PRs focused and clearly describe what changed and why.

## Releases

Releases are triggered by pushing version tags after bumping the matching product manifest version:

- Kernel: `kernel/v<version>` (`kernel/Cargo.toml`; publishes `duya-protocol` to crates.io plus the Linux x64 daemon)
- Packages: `packages/v<version>` (publishes `@duya-ai/protocol`, `@duya-ai/harness-sdk`, and `@duya-ai/client-sdk`)
- Python SDK: `python/v<version>` (`sdk/python/pyproject.toml`; publishes `duya-sdk` to PyPI; Python import: `duya_harness_sdk`)
- Web: `web/v<version>` (`apps/web/package.json`)
- Desktop: `desktop/v<version>` (`.github/workflows/release-desktop.yml`)
The CLI workflow (`.github/workflows/release-cli.yml`) stages validated
artifacts via pull request or manual dispatch. The CLI release tag namespace
remains `cli/v<version>`, but pushing a tag no longer creates a public Release.

## License

By contributing to Duya, you agree that your contributions will be licensed under the [MIT License](./LICENSE).
