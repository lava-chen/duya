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

For resource and service slots, resolution alone does not add a grant.
`buildContractSlotGrants` only derives service grants when its trusted caller
explicitly supplies a policy; a Host must separately authorize the selected
resource, actions, Actor and scope before doing so. A dynamically scoped
service such as [semantic memory](memory-contract.md) requires the Host to
create its bindings and grants for each authorized session.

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

The Coordinator uses a native tools loop. Tasks are project records, not a
spawn trigger. The model calls `create_agent` against a resolved slot.
The Worker contract accepts an Actor-authored `user_msg` with
`delegation: { task_id, mode }` and returns `coding.subagent_result` to its
supervisor. The Worker retains its own history across reusable runs; a
one-shot Subagent terminates after reporting. Use that wire behavior, not
a Coding package import, when implementing a replacement provider.

Desktop derives launch grants from the available bundled contract plan, or
from a plan explicitly supplied by its Host connection. CLI resolves
installed plugins and operator overrides when assembling the distribution.
A missing optional binding does not block a Coordinator project; it removes
delegation. The Kernel rechecks the slot and attenuation at spawn. A
worktree is only a workspace isolation boundary; it is not automatic merge.

See the [Coordinator README](../agents/coordinator/README.md) for the demo.
The [contract delegation test](../apps/cli/src/contract-delegation-e2e.test.ts)
covers the CLI session entry point and Kernel enforcement.
