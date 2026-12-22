# `@duya-ai/protocol`

Canonical Duya Kernel v1 protocol schema (`schema.json`), runtime constants, and generated TypeScript bindings.

## Install

```bash
npm install @duya-ai/protocol
```

Requires **Node.js 22+**.

## Compatibility

| `@duya-ai/protocol` | `duya-kerneld` Protocol | Stability |
| --- | --- | --- |
| `0.1.0` | `"1"` (`"1"` / `"1.<minor>"`) | Stable (v1 wire contract) |

See the [Compatibility, Stability & Support Policy](https://github.com/lava-chen/duya/blob/master/docs/compatibility.md) for additive evolution rules, deprecation windows, and stability tiers.

## Exports

- `@duya-ai/protocol`: Generated TypeScript types (`WireFrame`, `KernelErrorCode`, `HelloRequest`, `HelloReply`, `KernelHealthReply`, etc.), constants (`PROTOCOL_VERSION`, `MAX_FRAME_BYTES`, `DEFAULT_LEASE_TTL_MS`, `DEFAULT_HEARTBEAT_INTERVAL_MS`), and `loadProtocolSchema()`.
- `@duya-ai/protocol/model-catalog`: Type definitions for the Host model catalog port.
- `@duya-ai/protocol/schema.json`: Canonical JSON Schema bundle for Kernel v1 RPC and records.

## Quick start

```ts
import {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_LEASE_TTL_MS,
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  loadProtocolSchema,
  type KernelError,
  type KernelErrorCode,
  type KernelHealthReply,
} from "@duya-ai/protocol";

const schema = loadProtocolSchema();
const defs = (schema.$defs ?? schema.definitions ?? {}) as Record<string, unknown>;

console.log({
  protocolVersion: PROTOCOL_VERSION,
  maxFrameBytes: MAX_FRAME_BYTES,
  leaseTtlMs: DEFAULT_LEASE_TTL_MS,
  heartbeatIntervalMs: DEFAULT_HEARTBEAT_INTERVAL_MS,
  schemaTypes: Object.keys(defs).length,
});

function isFatalLeaseCode(code: KernelErrorCode): boolean {
  return code === "STALE_EPOCH" || code === "LEASE_EXPIRED" || code === "UNAUTHORIZED";
}

function summarizeError(err: KernelError): string {
  return `${err.code} (retryable=${String(err.retryable)}, fatalLease=${isFatalLeaseCode(err.code)})`;
}

export function formatHealth(health: KernelHealthReply): string {
  return `protocol=${health.protocol_version} sandbox=${health.sandbox_mode}:${health.sandbox_backend}`;
}

export { summarizeError };
```

## Error handling quick reference

| Code / Signal | Meaning | Recommended action |
| --- | --- | --- |
| `STALE_EPOCH` | Another lease incarnation owns the actor | Exit immediately; do not commit or retry |
| `LEASE_EXPIRED` | Lease TTL lapsed before heartbeat | Exit immediately; wait for scheduler reclaim |
| `EFFECT_UNKNOWN` | A mutation outcome is uncertain after crash/disconnect | Do **not** retry with a new key; reconcile via `resolve_effect` |
| `CANCEL` / `CANCELLED` | Cooperative turn cancellation | Abort the in-flight turn, keep the process alive, and commit/park cleanly |
| `retryable: true` | Transient failure | Retry only reads or mutations reusing the **same** `idempotency_key` |

`KernelErrorCode` values are permanent within protocol major version `"1"` and are never repurposed.

## Code generation & compatibility checks

All bindings and `schema.json` are generated from `kernel/crates/duya-protocol`—do not edit generated files by hand. Run from the repository root:

```bash
npm run kernel:codegen          # Regenerate schema.json and TS bindings
npm run kernel:codegen:check    # Verify zero drift against Rust source
npm run protocol:compat:check   # Verify no breaking changes vs kernel/protocol/v1/schema.baseline.json
```

## License

MIT — see [LICENSE](https://github.com/lava-chen/duya/blob/master/LICENSE).
