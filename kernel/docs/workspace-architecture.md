## 10. Workspace layout, crate graph, and code generation

### 10.1 Dual-repository boundary

- **`duya-kernel`** (`/home/lavachen/Projects/duya-kernel`): Rust microkernel,
  protocol schema, official TS/Python/Rust SDKs, P0 examples. Zero dependency on
  `duya`.
- **`duya`** (`/home/lavachen/Projects/duya`): product monorepo owning user
  config (`~/.duya/`, `.duya/`), Plugin Manager, MCP Provider bridge, Desktop,
  TUI, and Web; consumes versioned SDKs and the `duya-kerneld` binary.

### 10.2 Layout and crate DAG

```text
duya-kernel/
├── Cargo.toml / justfile / docs/spec.md
├── protocol/v1/{schema.json, wire-spec.md}
├── crates/
│   ├── duya-protocol/          # serde + ts-rs + schemars only
│   ├── kernel-core/            # pure state machines, JCS hash, capability matcher, traits (zero I/O)
│   ├── kernel-storage-sqlite/  # WAL Group Commit (FULL) + read pool + >64KiB zstd blob GC + archival
│   ├── kernel-drivers/         # built-in /fs (cap-std), /process, /net, /secrets (RAM), provider proxy, mocks
│   ├── kernel-host/            # tokio scheduler, lease mgr, supervisor, UDS/WS, lineage watch
│   ├── duya-sdk/               # Rust protocol re-export + control-plane and harness clients
│   └── kerneld/                # duya-kerneld CLI (serve / inspect / doctor; flags only, no config file)
├── sdks/{typescript, python}/  # duya-sdk (npm / PyPI); internal TS layers stay private
└── examples/{pi-minimal-ts, planner-loop-py, mock-provider-ts}/
```

Acyclic crate DAG:
`duya-protocol <- kernel-core <- {kernel-storage-sqlite, kernel-drivers} <- kernel-host <- kerneld`;
`duya-sdk` depends only on `duya-protocol`.

