# duya-protocol

Canonical wire protocol frames, syscall payloads, domain records, and error codes for the Duya microkernel.

> **Library only:** `duya-protocol` contains zero runtime logic and zero I/O. It is **not** the `duya-kerneld` daemon binary.

## Cross-Language Type Generation

All TypeScript and Python SDK protocol types are derived from the Rust definitions in this crate:

- JSON Schema via [`schemars`](https://crates.io/crates/schemars) (`ProtocolSchemaBundle`).
- TypeScript bindings via [`ts-rs`](https://crates.io/crates/ts-rs).

## Related Crates & Docs

- Harness client library: [`duya-harness-sdk`](../duya-harness-sdk/README.md) (async Rust SDK for connecting to `duya-kerneld` over Unix domain sockets).
- Compatibility & versioning policy: [docs/compatibility.md](https://github.com/lava-chen/duya/blob/master/docs/compatibility.md)
