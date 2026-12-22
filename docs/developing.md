# Developer guide

Choose the SDK by what your process owns. A Harness runs inside a Kernel-managed actor; a Client connects to the control plane. Neither needs to embed the Rust scheduler. See the [compatibility & stability policy](compatibility.md) for API tiers, protocol guarantees, and platform sandbox support.

| Goal | Start with | Source example |
| --- | --- | --- |
| Write a TypeScript Harness | [Harness SDK](../sdk/typescript/packages/harness-sdk/README.md) | [Minimal TypeScript harness](../kernel/examples/pi-minimal-ts/index.mjs) |
| Write a Python Harness | [Python SDK guide](../sdk/python/README.md) ([pyproject.toml](../sdk/python/pyproject.toml)) | [Planner loop](../examples/planner-loop-py/main.py) |
| Write a Rust Harness | [Rust Harness SDK](../kernel/crates/duya-harness-sdk) | [Kernel specification](../kernel/docs/spec.md) |
| Build a client that observes actors and handles approvals | [Client SDK](../sdk/typescript/packages/client-sdk/README.md) | [Actor tree observer tests](../sdk/typescript/packages/client-sdk/test/tree.test.mjs) |
| Use protocol schema & generated bindings | [Protocol package](../sdk/typescript/packages/protocol/README.md) | [Schema baseline](../kernel/protocol/v1/schema.baseline.json) |
| Implement a model-capability provider | [Protocol specification](../kernel/docs/spec.md) | [TypeScript model provider](../examples/model-provider-ts/server.mjs) |
| Ship a Coding-style Agent with UI/TUI contributions | [Repository architecture](architecture.md) | [Coding plugin manifest](../agents/coding/duya-plugin.json) |

To iterate on a local Harness against a temporary `duya-kerneld` instance in one command:

```bash
npm run dev:harness -- --cmd node --arg <path-to-harness-entry> --prompt "Hello"
```

For standalone examples and registry install commands, see the [examples guide](../examples/README.md).

## Durable Harness loop

1. Connect and bootstrap the current actor lease. Recover checkpoint state and reconcile unresolved effects; do not blindly rerun effects with unknown outcomes.
2. Receive a message, then invoke only capabilities the actor has been granted. Use trap handling for approvals rather than treating an approval request as a tool failure or a success.
3. Commit the state update, entries, and exact consumed message sequences together. Store small control state in the checkpoint and append growing history as entries.
4. Park when you need new input or a condition. For child tasks, use the SDK's atomic wait primitive. A client disconnect is not an authority to start an extra model turn.

Read the [Harness implementation notes](../kernel/docs/harness-implementation-notes.md) and [Kernel specification](../kernel/docs/spec.md) for recovery and conflict rules. A working low-level example is not a promise that a third-party Harness can bypass product registration, permissions, or model provisioning.

## Compose Harnesses

Declare versioned `contracts.provides` and `contracts.consumes` in the plugin
manifest. Use the TypeScript Harness SDK`s `actors.delegate(slot, input)`
for a bound Harness slot, not an arbitrary template name. See
[manifest resolution and runtime authority](harness-contracts.md) for
defaults, overrides and the Coordinator end-to-end example.

## Validate a change

Run from the repository root:

| Scope | Command |
| --- | --- |
| Workspace imports and type boundaries | `npm run check` and `npm run typecheck` |
| TypeScript behavior | `npm test`, or `npx vitest run <test-file>` for a targeted change |
| Rust and protocol | `npm run kernel:check`, `npm run kernel:test`, `npm run kernel:codegen:check`, `npm run protocol:compat:check` |
| Kernel behavior across processes | `npm run kernel:conformance` on a Linux environment with Bubblewrap for isolation gates |
| SDK distribution | `npm run verify:packages` |
| Coding Bash and sub-agent flow | [Joint regression](coding-tasks.md#verify-from-source) |
| Desktop build and smoke | `npm run test:e2e` |

If you change schema definitions, run `npm run kernel:codegen` and check the generated changes rather than editing generated TypeScript by hand.
