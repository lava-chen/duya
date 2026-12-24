# Duya

**Duya is a local-first agent workbench powered by a Rust microkernel.** Desktop, CLI/TUI, and Web are clients; the official Coding Agent is a replaceable Harness. [MIT license](LICENSE).

> **Current source vs. downloads:** The source on `master` runs agents through `duya-kerneld`. The older `v0.x` GitHub downloads are from the previous TypeScript Host generation, including the release labeled “Latest.” For a Kernel-based CLI, use the CLI prerelease below. [Version history and archived downloads](docs/release-history.md).

## Install the CLI

The [Duya CLI preview](https://github.com/lava-chen/duya/releases/tag/cli/v0.1.0-rc.1) is available for Linux and macOS on x64 and arm64. Windows is not part of this preview.

```sh
curl -fsSL https://raw.githubusercontent.com/lava-chen/duya/refs/tags/cli/v0.1.0-rc.1/apps/cli/install.sh -o duya-install.sh &&
  sh duya-install.sh --version 0.1.0-rc.1
duya --version
```

See the [installer guide](docs/cli-installer.md) for installation paths and troubleshooting. SDK packages below do not install the CLI or the Kernel daemon.

## Start here

| Goal | Guide |
| --- | --- |
| Install the CLI/TUI preview (Linux or macOS) | [CLI 0.1.0-rc.1](https://github.com/lava-chen/duya/releases/tag/cli%2Fv0.1.0-rc.1) · [Install alongside an existing copy](docs/clients.md#release-packages) |
| Build from source and get a first reply | [Quickstart](docs/quickstart.md) |
| Set up Desktop, TUI, or Web | [Client guide](docs/clients.md) |
| Run a background Bash job or delegate to a child | [Coding task guide](docs/coding-tasks.md) |
| Write a Harness, build a client, or contribute | [Developer guide](docs/developing.md) |
| Diagnose a startup, model, or task error | [Troubleshooting](docs/troubleshooting.md) |
| Run Coding with restricted network or review an isolated patch | [Execution profiles and approvals](docs/execution-security.md) |
| Delegate across Harnesses | [Harness contracts](docs/harness-contracts.md) |
| Browse and install extensions | [Plug-in Marketplace](docs/plugin-marketplace.md) |
| Write in a local Markdown folder | [Notebook guide](agents/notebook/README.md) |
| Try reviewed project memory | [Dreaming and project memory](docs/project-memory.md) |

[Browse all repository docs](docs/README.md) or open the [website guide](https://www.duya.dev/docs).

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

## What is implemented on master

- The Linux TUI offers read-only inspection, a writable profile with brokered package-source access, and an OCI-backed profile that works on an isolated Git export. Returning a patch to the original checkout requires explicit review and approval.
- A Host can bind a Harness role to another registered Harness through a versioned contract. The Kernel checks the binding and the delegated permissions at spawn time. Coordinator and Coding are working examples.
- Desktop and TUI can browse and install supported Marketplace packages for a local Kernel; Web can browse the catalog without installing. Installing the GitHub skill does not authorize a GitHub account.
- Notebook edits ordinary Markdown in a local folder, with model assistance enabled explicitly for the current note.
- Experimental project memory can propose changes from approved Coding exports. CLI/TUI Auto-Dreaming is opt-in and never publishes automatically; Desktop/Web do not run the scheduler.

## Build with the SDKs

| What you are building | Install |
| --- | --- |
| A TypeScript Harness | `npm install @duya-ai/harness-sdk@0.1.0` |
| A TypeScript Client for a running Kernel | `npm install @duya-ai/client-sdk@0.1.0` |
| TypeScript protocol types or JSON Schema | `npm install @duya-ai/protocol@0.1.0` |
| A Python Harness | `python -m pip install duya-sdk==0.1.0` |
| A Rust consumer of the wire protocol | `cargo add duya-protocol@0.1.0` |

The Python import is `from duya_harness_sdk import connect_harness`. The Rust crate is a protocol library, not a Kernel executable. Use the [standalone examples](docs/examples/README.md) or the [developer guide](docs/developing.md); the built-in Coding Agent under `agents/coding` is a fuller workspace example.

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
│   ├── coding/                  # Official Coding Agent built on the Harness SDK
│   ├── coordinator/             # Project planning and delegated workers
│   ├── notebook/                # Markdown writing workbench
│   └── dreaming/                # Experimental reflection and governed project memory
├── apps/
│   ├── desktop/                 # Electron app, native resources, installers
│   ├── cli/                     # CLI/TUI, Host assembly, worker and installers
│   └── web/                     # Browser client and loopback static server
├── docs/                        # Architecture and project documentation
└── scripts/                     # Workspace builds, ABI checks, and plugin tools
```

## Status and limits

- The source workflows and the published installers are separate. Product workflows use scoped tags such as `desktop/v*`, `cli/v*`, and `web/v*`; verify artifact startup and daemon availability before treating a packaging build as a usable release.
- The Kernel supports durable actors and capability-scoped execution; this is not a blanket guarantee that every Harness is isolated by the OS. See the [isolation design](kernel/docs/rfc-0002-harness-isolation.md).
- Web is local-only, not a remote, multi-user deployment. Do not expose the Kernel endpoint to the internet.
- Legacy application data and plug-ins are not documented as an in-place upgrade path. Keep a backup and treat the current source workbench as a separate generation.

## License

[MIT](LICENSE)
