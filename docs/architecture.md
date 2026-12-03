# Duya repository architecture

## Workspace layout

```text
apps/
  desktop/                  Electron application, native integrations, installer
  cli/                      CLI and terminal interface
  web/                      Browser client and loopback BFF
packages/
  ai/                       Model providers, protocol adapters, auth, and catalog (@duya/ai)
  harness/                  Pure agent harness framework: protocol, traits, runtime, kits (@duya/harness)
  client/                   Kernel-native client core and local host bootstrapper (@duya/client)
  plugin/                   Unified plugin manifest, activation plan, and Node loader (@duya/plugin)
  tui-sdk/                  Shared TUI extension contract and formatting helpers (@duya/tui-sdk)
  ui/                       Shared React interface (@duya/ui, private during Desktop Kernel migration)
agents/
  coding/                   Official Coding Agent plugin built on @duya/harness and @duya/tui-sdk (@duya/agent-coding)
kernel/
  crates/                   Rust microkernel and daemon
  sdks/                     TypeScript and Python SDKs
  providers/                Kernel-side model and tool providers
scripts/                    Workspace builds and development tooling
tests/fixtures/legacy-agent/ Retired Agent source snapshot used by audits
```

The CLI owns its terminal engine, Markdown layout, and timeline under
`apps/cli/src/tui/`. These modules are internal to the application.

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
shared infrastructure packages are `@duya/ai`, `@duya/harness`, `@duya/client`,
and `@duya/ui` (still private pending Desktop Kernel migration);
official agents live under `agents/*` (currently `@duya/agent-coding`) and
consume `@duya/harness` strictly via public exports with no private runtime
privileges. `@duya/client` and the CLI TUI kernel (`apps/cli/src/tui/`) have
zero dependency on concrete agents; `@duya/cli` declares bundled agent plugins
in `apps/cli/package.json` (`duya.bundledPlugins`) and discovers them via
`duya-plugin.json`.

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
