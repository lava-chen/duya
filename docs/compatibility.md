# Compatibility, Stability & Support Policy

This document defines the stability tiers, protocol compatibility rules, platform sandbox guarantees, release channels, and license policy for Duya (`duya-kerneld`, the protocol schema, and official SDKs).

## API Stability Tiers

| Tier | Scope | Guarantee |
| --- | --- | --- |
| **Stable (v1 wire contract)** | `duya-protocol` core wire frames, core syscalls (`hello`, `bootstrap`, `receive`, `poll_steer`, `invoke`, `commit`, `park`, `resolve_effect`, `spawn`, `send`), and `KernelErrorCode` meanings | Additive-only evolution within protocol major version `"1"`. Breaking wire or semantic changes require a new major protocol version (`"2"`). |
| **Beta** | Higher-level SDK ergonomics: `actors.delegate`, turn/safety helpers (`createTurnTracker`, `reconcileOnBootstrap`, `createDeterministicIdempotencyKey`, `isLeaseLostError` in TypeScript; `TurnScope`, `reconcile_on_bootstrap`, `deterministic_idempotency_key` in Python; `TurnTracker`, `deterministic_idempotency_key` in Rust), `@duya-ai/client-sdk/models`, the `duya-harness-sdk` Rust crate, and `duya-sdk` Python parity methods | APIs may be refined with clear release notes during `0.x`. Core semantics align with the v1 wire contract. |
| **Experimental** | `dreaming` / `memory` contracts (`@duya-ai/harness-sdk/memory`, `@duya-ai/harness-sdk/memory-contract`) and experimental workbench features | May change or be removed without a deprecation window. Pin exact package versions if consuming externally. |

## Compatibility Guarantees (`0.x` vs `1.0`)

### Wire Protocol Evolution (Major Version `"1"`)

- **Additive-only changes within `"1"`**: New optional request/reply fields, new enum/capability strings, and new syscalls may be added without bumping the major version. Existing required fields, field types, and syscall semantics remain stable.
- **Version negotiation**: `hello()` accepts protocol version `"1"` and `"1.<minor>"` (rejecting incompatible major versions).
- **Unknown fields ignored**: Readers (clients, harnesses, and providers) must ignore unrecognized fields in JSON frames and records to remain forward-compatible with newer `duya-kerneld` builds.
- **Error codes never repurposed**: Values in `KernelErrorCode` keep their documented meanings permanently. New failure conditions receive new error code variants rather than overloading existing ones.

### Feature Capability Negotiation

- **Harness handshake (`hello`)**: Harnesses advertise optional `supported_features` in `HelloRequest`, and `duya-kerneld` replies with `negotiated_features` and `protocol_version` in `HelloReply`. Both sides only enable optional protocol extensions present in `negotiated_features`.
- **Control-plane discovery (`kernel.health`)**: Clients query `kernel.health` to inspect `protocol_version`, `capabilities`, `durability_mode`, `sandbox_mode`, and `sandbox_backend` before relying on optional daemon features or OS isolation guarantees.

### CI Compatibility Gates

- **Codegen drift check**: `npm run kernel:codegen:check` verifies `kernel/protocol/v1/schema.json` and generated TypeScript bindings in `@duya-ai/protocol` match `kernel/crates/duya-protocol`.
- **Schema breaking-change gate**: `npm run protocol:compat:check` diffs the current schema against `kernel/protocol/v1/schema.baseline.json` and fails on removed fields, narrowed types, or other backwards-incompatible changes within protocol v1.

### Deprecation Window Policy

- **During `0.x`**: Deprecated Beta APIs are called out explicitly in release notes and migration guides before removal.
- **Once `1.0` ships**: Deprecated Stable or Beta APIs stay supported for a minimum of **2 minor releases** before removal in a subsequent major version bump.

### SDK & Kernel Compatibility

| Component | Current Version | Protocol Version |
| --- | --- | --- |
| `duya-kerneld` | `0.1.0` | `"1"` |
| `@duya-ai/protocol` | `0.1.0` | `"1"` |
| `@duya-ai/harness-sdk` | `0.1.0` | `"1"` |
| `@duya-ai/client-sdk` | `0.1.0` | `"1"` |
| `duya-sdk` (Python: `duya_harness_sdk`) | `0.1.0` | `"1"` |
| `duya-harness-sdk` (Rust) | `0.1.0` | `"1"` |

## Platform & Sandbox Support Matrix

Process isolation in `/process` and harness sandboxing is controlled by `--sandbox` (`enforce`, `best_effort`, or `disabled`). Always inspect `kernel.health` (`sandbox_mode` and `sandbox_backend`) at runtime rather than assuming OS enforcement is active.

| Platform | OS Sandbox Backend | `Enforce` | `BestEffort` | `Disabled` |
| --- | --- | --- | --- | --- |
| **Linux** | `bwrap` (Bubblewrap mount, PID, IPC, UTS, net namespaces) | Requires `bwrap`; fails closed if unavailable (`DRIVER_ERROR`) | Uses `bwrap` if available; otherwise falls back to `env_clear()` + virtual `cwd` confinement | Skips OS sandbox (trusted tests only) |
| **macOS** | Seatbelt (`sandbox-exec` profile derived from `MountSpec`) | Requires `sandbox-exec`; fails closed if unavailable (`DRIVER_ERROR`) | Uses Seatbelt profile if available; otherwise falls back to `env_clear()` + virtual `cwd` confinement | Skips OS sandbox (trusted tests only) |
| **Windows** | Not yet implemented | Fails closed (`DRIVER_ERROR`) | Falls back to `env_clear()` + virtual `cwd` confinement | Skips OS sandbox (trusted tests only) |

> **Runtime visibility**: `kernel.health` reports both `sandbox_mode` (`enforce`, `best_effort`, or `disabled`) and `sandbox_backend` so clients and operators can verify the active isolation mechanism before running untrusted workloads.

## Release Channel Policy

- **Legacy `v0.x` TypeScript Host releases (unscoped tags, e.g. `v0.8.1`)**: Older GitHub releases—including the older GitHub "Latest" release—predate the Rust Kernel workbench. They remain archived for historical reference and existing installs; their configurations, data, and plug-in APIs are not compatible with the current Kernel generation.
- **Current Kernel-generation scoped tags**: Every publishable component uses its own tag prefix and manifest version:
  - `kernel/v<version>` (`kernel/Cargo.toml`) — `duya-protocol` crate and `duya-kerneld` binaries
  - `packages/v<version>` (`sdk/typescript/packages/*/package.json`) — `@duya-ai/protocol`, `@duya-ai/harness-sdk`, `@duya-ai/client-sdk`
  - `python/v<version>` (`sdk/python/pyproject.toml`) — `duya-sdk` on PyPI (`duya_harness_sdk` import)
  - `cli/v<version>` (`apps/cli/package.json`) — CLI/TUI release
  - `desktop/v<version>` (`apps/desktop/package.json`) — Electron Desktop release
  - `web/v<version>` (`apps/web/package.json`) — Web workbench release
- **GitHub "Latest" pointer**: GitHub "Latest" must track the current Kernel generation on the next stable cut (it has not yet been updated from the legacy `v0.x` line). See [release history](release-history.md) for current release status.

## License Policy

Duya is licensed under the **[MIT License](../LICENSE)** across the entire repository, including:

- Root product monorepo (`apps/*`, `packages/*`, `agents/*`)
- TypeScript SDK packages (`@duya-ai/protocol`, `@duya-ai/harness-sdk`, `@duya-ai/client-sdk`)
- Python SDK (`duya-sdk` / `duya_harness_sdk`)
- Rust workspace crates under `kernel/` (including `duya-protocol` and `duya-harness-sdk`)
