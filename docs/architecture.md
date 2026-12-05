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
  coding/                   Official Coding Agent package built on the Harness SDK (@duya/agent-coding)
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
official agents live under `agents/*` (currently `@duya/agent-coding`) and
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

### Environment、Workspace 与 Harness 的边界

See [Execution security and acceptance gates](execution-security.md) for implemented guarantees and remaining backend and network work.

- **Execution Sandbox** 约束 Kernel 代为执行的工具子进程。当前本机后端使用会话绑定的策略。域名白名单约束 `/net` 的目标，进程保持网络隔离。Kernel 托管代理仍需设计进程到代理的受控通道、请求归属、DNS 校验和审计。 `read_only` 默认只读工作区和执行所需的系统运行库，仅允许写私有临时目录；`read_only` 和 `strict` 默认断网；当前 `workspace` 仍默认联网，在可验收的代理接通前不把它描述为受控出网。结构化能力走 Grant 与审批，不因某项操作获批而放宽整个 Shell。
- **Harness Sandbox（RFC 0002 议题）** 约束 Harness 程序自身，包括直接文件和网络访问。普通 `command` Harness 仍是受信任的本地进程。Linux 提供显式的 `isolated_command`，用于单文件 Harness 的独立 OS 隔离和受限 IPC。详见 [RFC 0002](../kernel/docs/rfc-0002-harness-isolation.md)。
- **Workspace Provisioning** 属于产品层，负责创建 Git worktree、选择目录、准备依赖和管理生命周期。CLI 可以制备一个独立 worktree，再把其目录作为会话根。Environment 表示执行位置。SSH 与容器使用目标 worker 执行 `/fs` 和 `/process`，接入说明见 [RFC 0002](../kernel/docs/rfc-0002-harness-isolation.md#ssh-与容器-environment)。
