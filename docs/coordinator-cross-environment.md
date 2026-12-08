# Coordinator cross-environment boundary

A project Worker is a supervised Kernel child, not a second root session. The current
[spawn request](../kernel/crates/duya-protocol/src/syscalls.rs) has no independent
child environment field. [Kernel spawn](../kernel/crates/kernel-host/src/host.rs)
applies [environment attenuation](../kernel/crates/kernel-environment/src/policy.rs):
the child inherits the parent binding and may narrow workspace and permissions.
The Coordinator can therefore validate the same environment ID and accept a more
limited directory, but it rejects foreign IDs before any process, approval, or
Actor creation. No Shell or SSH command is used to simulate a Worker.

The client can create a **root** session in an independently selected environment.
That root does not share authenticated parent receipts, lifecycle, or the child
spawn ledger. Existing SSH and container backends route eligible resource calls
to their target environment; that is distinct from placing a Harness process
on a remote executor.

## Proposed Kernel boundary (not implemented)

1. The operator configures named target environments, with immutable IDs and allowed
   workspace roots. Models cannot supply an arbitrary host, socket, path, or credentials.
2. A supervised delegation request identifies the parent, registered contract slot,
   target environment and requested scope. A trusted user action approves that exact
   combination; scope, expiry and authorization are checked again at dispatch time.
3. Kernel atomically admits the child with its authenticated lineage and exact grants
   under a stable request key. A retry after a crash returns the same child, not a
   second root or another remote write.
4. Preserve the currently supported same-environment path while separately testing
   authorization, revoked or changed presets, scope containment, parent cancellation,
   receipt authentication, and crash replay through a real remote backend.

A change to the public spawn request or a new authorized primitive needs a separate
ABI decision. No Kernel or SDK surface is changed by the current Worker model and
workspace-scope work.
