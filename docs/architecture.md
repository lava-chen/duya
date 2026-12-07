# Duya repository architecture

## Workspace layout

```text
apps/
  desktop/                  Electron application, native integrations, installer
  cli/                      CLI and terminal interface
  web/                      Browser client and loopback static server
packages/
  ai/                       Model providers, protocol adapters, auth, and catalog (@duya/ai)
  client/                   Kernel-native client core and local host bootstrapper (@duya/client)
  mcp/                      MCP transport, supervision, and provider adapters
  plugin/                   Unified plugin manifest, activation plan, and Node loader (@duya/plugin)
  tui/                      Terminal interface SDK for agents and TUI extensions (@duya/tui)
  ui/                       GUI SDK, React primitives, and semantic styles (@duya/ui)
  client/src/browser-host/    Shared Desktop/Web product host shell and sandboxed plugin bridge
agents/
  coding/                   Official Coding Agent built on the Harness SDK
  coordinator/              Project Coordinator and worker adapters
  dreaming/                 Experimental project memory and reflective Harness workers
kernel/
  crates/                   Rust microkernel and daemon
  providers/                Kernel-side tool providers
scripts/                    Workspace builds and development tooling
tests/fixtures/legacy-agent/ Retired Agent source snapshot used by audits
```

The CLI owns its terminal engine, Markdown layout, and timeline under
`apps/cli/src/tui/`. These modules are internal to the application.

The npm workspace declarations in the root `package.json` are authoritative.
The shared TypeScript workspaces currently live under `packages/`; Kernel SDKs
have their own workspace under `sdk/typescript/packages/`.

## Product and Kernel boundary

Desktop and Web share the browser export of `@duya/client/host` and connect
to Kernel over authenticated WebSocket. Web serves its browser bundle over
loopback. Desktop uses Electron IPC for the native control plane. CLI/TUI
keeps the Node export for local Kernel, model and MCP bootstrap.

The Rust Kernel owns actors, capabilities, durability, and the effect ledger.
Product and agent packages share the Kernel SDKs and client projections.

The main npm package dependencies are declared in workspace manifests. Avoid
documenting removed package directories as active workspaces: the current
shared infrastructure packages are `@duya/ai`, `@duya/client`,
`@duya/mcp`, `@duya/plugin`, `@duya/tui`, and `@duya/ui`;
official agents live under `agents/*` and
use the SDK and own their runtime and presentation. The CLI distribution selects `@duya/agent-coding` as its default
Agent. `@duya/client` and the CLI TUI runtime stay independent of concrete agents.

An **Agent** is a runnable implementation built with the Harness SDK. Its
package's `duya-plugin.json` describes the process entry, protocol, traits, and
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

## Environment, workspace, and isolation

- **Environment** selects the execution location. **Workspace** defines the
  roots an Actor works with. Neither alone confines the process.
- **Execution sandbox:** Kernel policy constrains the subprocess behind
  structured tool calls. Linux TUI dev uses Bubblewrap and a brokered
  network; auto uses an isolated Git export and a managed OCI container with
  the same proxy policy. Host is explicitly unsandboxed and retains operation
  approvals. See [execution security](execution-security.md) for profiles,
  direct-network limits, and the approved patch workflow.
- **Harness sandbox:** an ordinary registered command is a trusted local
  process. Linux `isolated_command` confines the Harness itself, separately
  from how its tool calls execute. See the [isolation RFC](../kernel/docs/rfc-0002-harness-isolation.md).
- **Workspace provisioning** is a product responsibility. Coordinator task
  worktrees and TUI auto exports are different workflows; do not infer the
  same Git access or apply semantics from the word “isolated.”

## Cross-Harness collaboration and memory

The Host resolves [plugin dependencies and contract slots](harness-contracts.md).
The Kernel receives the trusted Harness bindings and enforces their ceilings
during delegation. Agent packages still own task policy and messages.
Provider mounts live under the same capability router; an ephemeral UDS
provider can now opt into cleanup on the registering client connection's
disconnect. This is a lifetime setting, not an authorization grant.

[Dreaming](project-memory.md) owns evidence selection, reflection, staging,
and publication policy in user space. Its CLI Host adapter supplies authorized
snapshots, starts or signals the scheduler, and attaches providers; the Kernel
executes Actors and scopes provider lifetimes. Coding does not import the
Dreaming runtime to consume approved memory.
