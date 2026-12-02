# Duya repository architecture

```text
kernel/                 Rust daemon, wire schema, SDKs, providers, conformance
apps/
  desktop/              Electron main/preload/renderer shell, voice, assets, installers
  cli/                  CLI/TUI, standalone Host and worker assembly, installers
  web/                  Browser shell, loopback Node BFF, local distribution
packages/               Shared Host, Harness, UI, client and capability libraries
plugins/                Example plugins
docs/                   Architecture and project documentation
scripts/                Workspace builds, ABI tools and plugin tooling
.github/workflows/      Change-based CI and version-tagged releases
```

## Kernel and product boundaries

The Kernel owns actor scheduling, capability enforcement, durable state and the
language-neutral wire protocol. Rust crates, the generated protocol schema, SDKs,
providers and conformance tests live under [kernel/](../kernel/README.md). The
Cargo workspace and lockfile there suffice to build the daemon. Node and Python
are used for cross-process conformance and examples.

The shipping products still run on the TypeScript Host. The Host protocol
(`@duya/agent-protocol`) describes their current runs, transcripts, permissions and
event streams. The Kernel protocol (`@duya/protocol`) defines the daemon's actor
and driver interface. Product cutover requires a client adapter, parity checks
for runs and permissions, and a persisted-data migration. The repository layout
allows those changes to proceed alongside the current product releases.

The active product dependencies are:

- Desktop → shared UI and Host → Harness and capability libraries. Electron
  owns native windows, IPC, local integrations and voice. Its installer embeds
  the CLI and its Host worker as executable artifacts. The Desktop manifest
  declares the CLI build dependency.
- CLI/TUI → Host HTTP/session APIs, command catalog and client state. CLI owns
  standalone Host startup and worker assembly. That assembly registers
  `duya_cli` directly from the same command definitions used by the terminal.
  The shared Gateway executable ships in both the CLI and Desktop distributions.
- Web → shared UI and the Host HTTP client. The browser talks to a loopback BFF
  and the BFF holds the Host credential. Web distribution includes static files
  and a bundled Node server. Its runtime needs a running compatible Host, which
  can be supplied by a separately installed CLI. The Web acceptance test uses
  the CLI worker assembly as an integration fixture.
- Shared libraries can depend on other shared libraries and the Kernel SDKs.
  Kernel workspaces can only depend on other Kernel workspaces. The npm manifest
  graph drives prerequisite builds and CI filters. A package is built once in a
  single prerequisite invocation, even when several consumers reach it.

## Retired code and persisted formats

The original Agent shell lives in `tests/fixtures/legacy-agent`. Source inventory
tests inspect that snapshot, outside npm workspaces, product builds and packaging.
Its remaining retirement checks include a packaged Electron-to-Host smoke
test. The active TypeScript Host, runtime and protocol have live consumers in
all three products. Compatibility fixtures and readers for previously persisted
transcripts remain part of those products until a data migration verifies them.

## Building and releasing

Run `npm ci` at the repository root for TypeScript. Each app owns its scripts and
version. The repository root provides aggregate validation and development
aliases. For Rust, run commands in `kernel/` with the Cargo lockfile.

| Product | Build | Release tag and version source |
| --- | --- | --- |
| Kernel | `cd kernel && cargo build --locked -p kerneld --bin duya-kerneld` | `kernel/v*`, `kernel/Cargo.toml` |
| Desktop | `npm run -w @duya/desktop build` | `desktop/v*`, `apps/desktop/package.json` |
| CLI/TUI | `npm run -w @duya/cli build` | `cli/v*`, `apps/cli/package.json` |
| Web | `npm run -w @duya/web build` | `web/v*`, `apps/web/package.json` |

Release workflows run independently. The Kernel workflow packages a Linux x64
daemon. The Web workflow publishes an archive that runs with Node 22 after
extraction. Desktop keeps its existing update feed and the CLI keeps its
existing archive names and checksum file. The root install scripts retain the
public raw URLs and delegate to the CLI-owned installers.

CI checks products affected by a changed workspace. In particular, CLI source
changes can affect the Desktop installer, while Desktop-only changes leave
CLI and Web CI untouched. Root workspace or lockfile changes check all
TypeScript products. Kernel CI runs its Rust and conformance jobs independently.
