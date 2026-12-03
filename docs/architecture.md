# Duya repository architecture

## Workspace layout

```text
apps/
  desktop/                  Electron application, native integrations, installer
  cli/                      CLI and terminal interface
  web/                      Browser client and loopback static server
packages/
  ai/                       Model providers, protocol adapters, auth, and catalog (@duya/ai)
  harness/                  Pure agent harness framework: protocol, traits, runtime, kits (@duya/harness)
  client/                   Kernel-native client core and local host bootstrapper (@duya/client)
  plugin/                   Unified plugin manifest, activation plan, and Node loader (@duya/plugin)
  tui-sdk/                  Shared TUI extension contract and formatting helpers (@duya/tui-sdk)
  ui/                       React components and semantic styles (@duya/ui)
  client/src/browser-host/    Shared Desktop/Web product shell and plugin runtime
agents/
  coding/                   Official Coding Agent package built on @duya/harness (@duya/agent-coding)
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

Desktop and Web share the browser export of `@duya/client/host` and connect
to Kernel over authenticated WebSocket. Web serves its browser bundle over
loopback. Desktop uses Electron IPC for the native control plane. CLI/TUI
keeps the Node export for local Kernel, model and MCP bootstrap.

The Rust Kernel owns actors, capabilities, durability, and the effect ledger.
Product and agent packages share the Kernel SDKs and client projections.

The main npm package dependencies are declared in workspace manifests. Avoid
documenting removed package directories as active workspaces: the current
shared infrastructure packages are `@duya/ai`, `@duya/harness`, `@duya/client`,
and `@duya/ui` (private shared components);
official agents live under `agents/*` (currently `@duya/agent-coding`) and
consume `@duya/harness` strictly via public exports with no private runtime
privileges. The CLI distribution selects `@duya/agent-coding` as its default
Agent. `@duya/client` and the CLI TUI runtime stay independent of concrete agents.

An **Agent** is a runnable implementation built with the Harness SDK. Its
package's `agent.json` describes the process entry, protocol, traits, and
resource requirements. The product registers the command with the Kernel,
which starts each Agent instance and controls its resource access. The CLI
distribution loads Coding Agent's optional renderer when starting the TUI.

A **Plugin** distributes optional capabilities such as extensions, MCP servers,
or skills. An **Extension** is a module that plugs into a host. A Harness
extension can add tools or hooks, and UI and TUI extensions can add renderers
or interactions. The client plugin activation plan selects presentation
contributions. The product selects its default Agent through its distribution.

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
