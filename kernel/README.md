# duya-kernel (`kernel/`)

100% self-contained, local-first, language-neutral Rust microkernel for durable agent actors.
Lives under `kernel/` inside the `duya` monorepo with zero dependency on `apps/*` or `packages/*` (can be split out into a standalone repository losslessly at any time).

See [docs/spec.md](docs/spec.md) for the normative architecture, wire protocol,
SQLite storage contract, and conformance gates.

## Layout

```text
kernel/
├── Cargo.toml
├── justfile
├── docs/spec.md
├── protocol/v1/schema.json
├── crates/
│   ├── duya-protocol/          # canonical wire & domain types (serde + schemars + ts-rs)
│   ├── kernel-core/            # zero-I/O pure state machines, JCS hash, capability matcher, traits
│   ├── kernel-storage-sqlite/  # single-writer Group Commit (FULL) + read pool WAL store
│   ├── kernel-drivers/         # /fs (cap-std), /process (bwrap), /net (SSRF + secrets), /secrets, provider proxy
│   ├── kernel-host/            # Tokio scheduler, supervisor, UDS NDJSON + WebSocket (--ws-listen)
│   └── kerneld/                # single-binary duya-kerneld daemon (CLI flags only)
├── providers/
│   └── mcp-bridge-ts/          # standalone stdio MCP JSON-RPC 2.0 Bridge (/ext/mcp/<server>/*)
├── examples/
│   ├── pi-minimal-ts/
│   └── mock-provider-ts/
└── scripts/
    ├── run-p0-e2e.mjs
    └── run-p1-e2e.mjs
```

## Verification

```bash
just codegen       # export protocol/v1/schema.json and @duya-ai/protocol TS bindings
just check         # cargo clippy --workspace --all-targets -- -D warnings
just test          # cargo test --workspace
just conformance   # after npm ci at the repository root; build and run cross-process E2E
```
