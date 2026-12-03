# Duya

**A local-first agent workbench with Desktop, CLI/TUI, and Web clients, plus an independently buildable Rust microkernel.** The repository pairs TypeScript-hosted product clients with a separate Kernel runtime and an open agent Harness.

<p>
  <a href="https://github.com/lava-chen/duya/releases">
    <img src="https://img.shields.io/github/v/release/lava-chen/duya?style=flat-square" alt="Latest GitHub release">
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square" alt="MIT License">
  </a>
</p>

> **Project status:** The repository includes an independently buildable Rust Kernel, TypeScript and Python SDKs, a shared Harness, an official Coding Agent, and an MCP framework with a Kernel bridge. Desktop, CLI/TUI, and Web still use the TypeScript Host on their shipping product paths; the product cutover to the Kernel is not complete. Desktop is in public beta. CLI/TUI and Web remain in development, and Web is local-only.

Duya separates durable execution infrastructure from agent behavior. The Rust microkernel owns scheduling, persistence, capability enforcement, message delivery, and side-effect safety. Replaceable user-space harnesses own model reasoning, prompts, context engineering, and domain tools.

“Local-first” describes where the Host, workspace, and state run; it does not promise offline use. Remote model providers receive the context required for requests, and browser or connected tools make their own network calls. The Web BFF listens on loopback and connects to a local Host; it is not a hosted multi-user service.

## Architecture

```mermaid
flowchart TB
  subgraph surfaces["Product surfaces"]
    desktop["Desktop · Electron"]
    cli["CLI · TUI"]
    web["Web · browser"]
  end

  subgraph current["Current shipping product path"]
    bff["Loopback BFF"]
    host["TypeScript Host"]
    harness["TypeScript Harness"]
    desktop --> host
    cli --> host
    web --> bff --> host
    host --> harness
  end

  subgraph kernel["Rust microkernel · product cutover in progress"]
    sdk["Client and Harness SDKs<br/>Rust · TypeScript · Python"]
    daemon["duya-kerneld"]
    actors["Actors · fenced leases · channels<br/>Journal · checkpoints · state entries"]
    ledger["Two-phase Effect Ledger"]
    gateway["Capability Resource Gateway"]
    drivers["Built-in drivers<br/>/fs · /process · /net · /secrets"]
    providers["Mounted providers<br/>/models · /ext/*"]
    sdk -->|"UDS NDJSON / WebSocket"| daemon
    daemon --> actors
    daemon --> ledger
    daemon --> gateway
    gateway --> drivers
    gateway --> providers
  end

  model["@duya/ai Model Provider"] --> providers
  host -. "staged migration" .-> sdk
```

The diagram distinguishes the current product runtime from the Kernel path. The Kernel is a separate Rust workspace with its own protocol, SDKs, providers, and conformance suite. The products are moving toward that runtime in stages; they have not all cut over yet. See [the repository architecture](docs/architecture.md) and the [Kernel specification](kernel/docs/spec.md).

## Kernel design

- **Mechanism, not policy.** `duya-kerneld` does not own user configuration, prompt construction, an MCP implementation, or an agent loop. It accepts daemon options through CLI flags. Control planes mount providers and grant capabilities dynamically.
- **Durable actors.** Fenced leases (`lease_epoch`) prevent stale workers from committing. Channels use explicit acknowledgement, and immutable versioned checkpoints represent incremental state changes as O(1) entries. An idle actor can call `park()` and resume for a new message, resolved trap, or timer.
- **Side-effect safety.** Mutations pass through an ACID Effect Ledger with request-scoped idempotency and upfront budget reservation. If a process crashes during an effect, the ledger records `UNKNOWN` for reconciliation instead of silently replaying an irreversible action.
- **Capability-scoped resources.** Drivers expose resources such as `/fs`, `/process`, and `/net` through the same gateway used for mounted providers. Actors only receive the resource capabilities granted to them.
- **One public harness surface.** Built-in and community agents use the same Harness SDK. Agent packages describe their process entry and protocol in `agent.json`. Plugins package optional capabilities, including extensions, MCP servers, and skills.

## Build an agent

Choose the level of control that fits the task:

1. **Configure an existing agent.** Customize prompts, Skills, tools, and memory without writing a new runtime.
2. **Compose a TypeScript Harness.** Use the shared lifecycle shell with optional ReAct, context, Skills, and tool kits.
3. **Implement the Kernel ABI directly.** Write a custom harness in Rust, TypeScript, Python, Go, or another language that can speak the UDS NDJSON syscall protocol.

A small TypeScript Harness can load Skills through the capability-scoped filesystem and expose them as an extension:

```ts
import { runAgent } from "@duya/harness/runtime";
import { createReAct } from "@duya/harness/kits/react";
import {
  createSkillsExtension,
  loadSkills,
} from "@duya/harness/kits/skills";

await runAgent(async (ctx) => {
  const protocol = "community.research/v1";
  const traits = ["duya.conversation/v1", "duya.artifacts/v1"];
  const skills = await loadSkills(ctx.fs, [
    "/agent/skills",
    "/workspace/.duya/skills",
  ]);

  return {
    protocol,
    traits,
    strategy: createReAct({
      protocol,
      traits,
      modelProfile: "default",
      systemPrompt: "You are a research paper analysis assistant.",
    }),
    extensions: skills.length > 0 ? [createSkillsExtension(skills)] : [],
  };
});
```

For a lower-level harness, the Kernel ABI includes `hello`, `bootstrap`, `receive`, `poll_steer`, `invoke`, `commit`, `park`, `spawn`, and `send`. The normative request and response shapes are in [the protocol specification](kernel/docs/spec.md).

## Repository layout

```text
duya/
├── kernel/                     # Rust microkernel, protocol, SDKs, providers, conformance
│   ├── crates/                  # Core, storage, drivers, host, SDK, daemon
│   ├── sdks/                    # TypeScript and Python SDKs
│   ├── providers/               # Model provider and MCP bridge
│   ├── examples/                # Cross-language harnesses and mock providers
│   └── docs/spec.md             # Normative Kernel and protocol specification
├── packages/
│   ├── ai/                      # Model schemas, adapters, Kernel Model Provider
│   ├── harness/                 # Runtime, agent kits, extensions, ReAct starter
│   ├── client/                  # Kernel-native client core and local Host bootstrap
│   ├── mcp/                     # MCP schemas, transports, supervision, Kernel bridge
│   └── ui/                      # Shared React views
├── agents/
│   └── coding/                  # Official Coding Agent built on @duya/harness
├── apps/
│   ├── desktop/                 # Electron app, native resources, installers
│   │   └── voice/               # Voice input workspace
│   ├── cli/                     # CLI/TUI, Host assembly, worker and installers
│   └── web/                     # Browser client and loopback BFF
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

- **Desktop:** `npm run -w @duya/desktop dev`
- **CLI/TUI:** `npm run build:cli` followed by `npm run dev:tui`. The TUI fills the terminal pane by default. Type `/` to browse commands, use ↑/↓ to select, and press Enter to run or Tab to complete. Use `npm run dev:tui -- --inline` for the terminal’s native scrollback.
- **Web:** start a compatible local Host, then run `npm run -w @duya/web build` and `npm run -w @duya/web start`

For release downloads, see [GitHub Releases](https://github.com/lava-chen/duya/releases). The CLI installers are [`install.sh`](install.sh) and [`install.ps1`](install.ps1).

## Status and limits

- **Kernel:** Rust daemon, SQLite WAL storage, lease fencing, explicit-ack channels, incremental state entries, two-phase effects, capability-scoped resources, dynamic providers, and protocol code generation.
- **Agent framework:** `@duya/harness` provides lifecycle primitives, agent commands, traits, and optional kits. `@duya/agent-coding` implements the official coding agent on that public framework.
- **MCP:** `@duya/mcp` provides MCP schemas, transports, server supervision, and a Kernel Resource Provider bridge. Agents can use MCP resources granted to them by the Kernel.
- **Product integration:** `@duya/client` and the Kernel SDKs provide the Kernel-side client path, while the shipping Desktop, CLI/TUI, and Web products still run through the TypeScript Host. Completing that cutover remains future work.
- **Client status:** Desktop is the public-beta client. CLI/TUI and Web are under active development. The Web BFF connects to a local Host on loopback; it is not a hosted multi-user service and does not provide remote-user authentication.

Plugin permissions and process separation do not guarantee hardened operating-system isolation. Remote model providers determine their own availability, pricing, and data-retention policies.

## License

[MIT](LICENSE)
