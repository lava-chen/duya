# Harness contracts and delegation

Use a contract when an Agent needs a worker or reviewer but should not depend
on another Agent's implementation. A **capability ID** names the agreed
interface; a **slot** is the name the consumer uses for one role.

| Phase | Responsibility |
| --- | --- |
| Declare | In a [plugin manifest](../agents/coordinator/duya-plugin.json), a provider declares `contracts.provides` with a versioned ID, kind and Harness name. A consumer declares `contracts.consumes` with a slot, capability, optional preferred plugins and authority ceiling. |
| Activate | The Host checks required plugin dependencies, resolves available optional ones and orders registrations dependency-first. The contract plan matches active providers by kind/version and resolves preferences and priority. A missing required slot blocks that plugin; a missing optional one leaves the slot unavailable. |
| Bind | `slotBindings[consumerPluginId][slot]` takes precedence over global `contractBindings[capability]`. An unavailable or mismatched override emits a diagnostic and falls through to normal resolution. Use a new session after changing bindings. |
| Delegate | For a Harness contract, the Host registers the binding with the Kernel. In TypeScript, inspect `conn.contracts.list()` and use `conn.actors.delegate(slot, input)`. The Kernel resolves the binding at spawn, verifies the target and enforces parent grants and slot limits such as read-only workspace and maximum spawn depth. A manifest doesn't grant access on its own. |

Only trusted or Kernel-provider Harness contributions can register executable
templates through the product Host. A sandboxed GUI contribution does not
become a spawnable Harness. A binding is not a universal task protocol: both
implementations must understand that contract's task and receipt payloads.
See the [Harness SDK types](../sdk/typescript/packages/harness-sdk/index.d.ts).

## Coding and Coordinator

Coding provides `duya.harness.worker/v1` and `duya.harness.review/v1`.
Coordinator consumes them as `coding_worker` and `reviewer`; the latter
has a read-only workspace ceiling. Coding can bind a `coordinator` slot
back to Coordinator. These two-way role bindings are not a required-plugin
dependency cycle.

Coordinator is a long-lived Agent that owns the task graph, attempt fencing,
verification and worktree lifecycle. Kernel checkpoints are authoritative;
its workspace Markdown files are views. Coordinator's task worktree review
and closure is distinct from [TUI auto patch approval](execution-security.md#review-patch-and-apply).
Its Desktop/Web UI is a plugin contribution. A CLI can create
a [registered Harness session](clients.md#third-party-harness-session);
the default Coding TUI is not a universal Harness client.

See the [Coordinator README](../agents/coordinator/README.md) for the demo.
The [contract delegation test](../apps/cli/src/contract-delegation-e2e.test.ts)
covers the CLI session entry point and Kernel enforcement.
