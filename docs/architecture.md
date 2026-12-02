# Duya repository architecture

## Workspace layout

```text
apps/
  desktop/                  Electron application, native integrations, installer
  cli/                      CLI and terminal interface
  web/                      Browser client and loopback BFF
packages/
  ai/                       Model providers and protocol adapters
  harness/                  Shared agent harness and extensions
  client/                   Product-side client and Host integration
  ui/                       Shared React interface
kernel/
  crates/                   Rust microkernel and daemon
  sdks/                     TypeScript and Python SDKs
  providers/                Kernel-side model and tool providers
scripts/                    Workspace builds and development tooling
tests/fixtures/legacy-agent/ Retired Agent source snapshot used by audits
```

The npm workspace declarations in the root `package.json` are authoritative.
The shared TypeScript workspaces currently live under `packages/`; Kernel SDKs
have their own workspace under `kernel/sdks/typescript/packages/`.

## Product and Kernel boundary

Desktop, CLI/TUI, and Web still use the TypeScript Host for their shipping
product paths. The Web BFF listens on loopback and connects to a local Host.
The Rust Kernel is independently buildable and owns its actor, capability,
durability, and effect-ledger protocols. Product migration to the Kernel is in
progress; the Kernel protocol and SDKs are not a replacement for the current
product Host yet.

The main npm package dependencies are declared in workspace manifests. Avoid
documenting removed package directories as active workspaces: the current
shared packages are `@duya/ai`, `@duya/harness`, `@duya/client`, and `@duya/ui`.

## Retired source fixture

`tests/fixtures/legacy-agent/` is an audit fixture, not a build input. Desktop
retirement tests recursively scan its TypeScript source and check selected
legacy call sites, so keep the full snapshot until those audits are replaced
with a narrower source of evidence.

## Build and release

Run npm commands from the repository root. Product scripts are owned by each
app workspace; the root provides shared build, typecheck, test, and development
commands. Run Rust commands from `kernel/` or use the root `kernel:*` aliases.

| Product | Build | Release tag and version source |
| --- | --- | --- |
| Kernel | `npm run kernel:build` | `kernel/v*`, `kernel/Cargo.toml` |
| Desktop | `npm run -w @duya/desktop build` | `desktop/v*`, `apps/desktop/package.json` |
| CLI/TUI | `npm run -w @duya/cli build` | `cli/v*`, `apps/cli/package.json` |
| Web | `npm run -w @duya/web build` | `web/v*`, `apps/web/package.json` |

Root `install.sh` and `install.ps1` preserve the public installer URLs and
delegate to the CLI-owned installers. Release workflows remain product
specific.

## CI filtering

CI selects product checks from workspace dependency closures. Root package,
lockfile, workspace-build, and Vitest configuration changes select the
relevant product checks; Kernel changes select the Kernel job.
