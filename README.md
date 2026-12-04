# Duya

**Duya is a local-first agent workbench powered by a Rust microkernel.** Desktop, CLI/TUI, and Web are clients; the official Coding Agent is a replaceable Harness. [MIT license](LICENSE).

> **Current source vs. downloads:** The source on `master` runs agents through `duya-kerneld`. The older `v0.x` GitHub downloads are from the previous TypeScript Host generation, including the release labeled “Latest.” They do not represent the current Kernel workbench. [Version history and archived downloads](docs/release-history.md).

## Architecture

```mermaid
flowchart TB
  desktop["Desktop · Electron shell"] --> gui["Shared Desktop/Web workbench"]
  web["Web · loopback static server"] --> gui
  gui -->|"Authenticated loopback WebSocket"| kernel["duya-kerneld · Rust"]
  cli["CLI / TUI · Node bootstrap"] -->|"Unix socket"| kernel
  kernel <-->|"Harness SDK · actor lifecycle and capabilities"| agent["Coding Agent or third-party Harness"]
  kernel --> state["SQLite · journal · checkpoints · effect ledger"]
  kernel --> providers["Capability drivers and mounted providers"]
```

The TypeScript bootstrap starts or attaches to the daemon and configures local providers. It does not run a second actor scheduler or maintain a second session store. Desktop IPC handles native shell functions; browser-facing agent operations use the Kernel protocol. See [repository architecture](docs/architecture.md) and the [Kernel protocol specification](kernel/docs/spec.md).

Local-first means the daemon and application state run locally; it does not mean offline. Remote models receive the context needed for requests.

## Kernel design

- **Mechanism, not policy.** `duya-kerneld` does not own user configuration, prompt construction, an MCP implementation, or an agent loop. It accepts daemon options through CLI flags. Control planes mount providers and grant capabilities dynamically.
- **Durable actors.** Fenced leases (`lease_epoch`) prevent stale workers from committing. Channels use explicit acknowledgement, and immutable versioned checkpoints represent incremental state changes as O(1) entries. An idle actor can call `park()` and resume for a new message, resolved trap, or timer.
- **Side-effect safety.** Mutations pass through an ACID Effect Ledger with request-scoped idempotency and upfront budget reservation. If a process crashes during an effect, the ledger records `UNKNOWN` for reconciliation instead of silently replaying an irreversible action.
- **Capability-scoped resources.** Drivers expose resources such as `/fs`, `/process`, and `/net` through the same gateway used for mounted providers. Actors only receive the resource capabilities granted to them.
- **One public harness surface.** Built-in and community agents use the same Harness SDK. Agent packages describe their process entry and protocol in `duya-plugin.json`. Plugins package optional capabilities, including extensions, MCP servers, and skills.

## Build an agent

Implement an Agent with the TypeScript or Python Harness SDK and declare its entrypoint in `duya-plugin.json`. The Coding Agent provides a complete example under `agents/coding`.

For a lower-level harness, the Kernel ABI includes `hello`, `bootstrap`, `receive`, `poll_steer`, `invoke`, `commit`, `park`, `spawn`, and `send`. The normative request and response shapes are in [the protocol specification](kernel/docs/spec.md).

## Repository layout

```text
duya/
├── kernel/                     # Rust microkernel, protocol, providers, conformance
│   ├── crates/                  # Core, storage, drivers, host, daemon
│   ├── providers/               # MCP bridge
│   ├── examples/                # Cross-language harnesses and mock providers
│   └── docs/spec.md             # Normative Kernel and protocol specification
├── sdk/                        # TypeScript and Python Kernel SDKs
├── packages/
│   ├── ai/                      # Model schemas, adapters, Kernel Model Provider
│   ├── client/                  # Kernel client, shared GUI host, local bootstrap
│   ├── plugin/                  # Plugin manifest and activation
│   ├── tui/                     # Terminal UI SDK
│   ├── mcp/                     # MCP schemas, transports, supervision, Kernel bridge
│   └── ui/                      # Shared React views
├── agents/
│   └── coding/                  # Official Coding Agent built on the Harness SDK
├── apps/
│   ├── desktop/                 # Electron app, native resources, installers
│   ├── cli/                     # CLI/TUI, Host assembly, worker and installers
│   └── web/                     # Browser client and loopback static server
├── docs/                        # Architecture and project documentation
└── scripts/                     # Workspace builds, ABI checks, and plugin tools
```

## Getting started

### Prerequisites

- Node.js 22 or newer and npm
- Rust stable for Kernel development

### Build and verify

Run TypeScript workspace commands from the repository root:

```bash
npm ci
npm run typecheck
npm test
```

Run Kernel commands from the repository root:

```bash
npm run kernel:check
npm run kernel:test
npm run kernel:build
npm run kernel:conformance
```

### Run a product locally

Build `duya-kerneld` with `npm run kernel:build` before starting the local clients.

- **Desktop:** from a clean checkout, install the Electron binary with `node node_modules/electron/install.js`, then run `npm run electron:dev`. The shell can attach to a protected local Kernel or launch one. A compatible binary can also be set via `DUYA_KERNEL_BIN`.
- **CLI/TUI:** run `npm run build:cli` and `npm run dev:tui`. The CLI starts or reuses a local daemon via Unix socket. Type `/` to browse commands, or use `npm run dev:tui -- --inline` for native terminal scrollback.
- **Web:** run `npm run build:web` and `npm run web-app` (default `127.0.0.1:5174`). In **Settings → Kernel**, connect to an already-running daemon using its authenticated loopback WebSocket URL and token. The static server does not start a daemon or proxy the Kernel connection. To use Coding, the daemon must also have the Coding Harness and a model provider configured.

## Status and limits

- The source workflows and the published installers are separate. Product workflows use scoped tags such as `desktop/v*`, `cli/v*`, and `web/v*`; verify artifact startup and daemon availability before treating a packaging build as a usable release.
- The Kernel supports durable actors and capability-scoped execution; this is not a blanket guarantee that every Harness is isolated by the OS. See the [isolation design](kernel/docs/rfc-0002-harness-isolation.md).
- Web is local-only, not a remote, multi-user deployment. Do not expose the Kernel endpoint to the internet.
- Legacy application data and plug-ins are not documented as an in-place upgrade path. Keep a backup and treat the current source workbench as a separate generation.

## License

[MIT](LICENSE)
