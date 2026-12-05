# Execution security: boundaries and acceptance gates

## Three distinct boundaries

1. **Capability authorization** decides whether an Actor can invoke a resource and action with specific arguments. An eligible operation can wait on a persisted approval. Approval authorizes that operation, not a new grant or a broader shell profile.
2. **Process confinement** applies to opaque commands. It determines filesystem access, direct networking, and the environment passed to the process. It does not replace capability authorization.
3. **Execution backend** enforces the confinement on the target. A transport or a pre-existing container is not proof that it enforces a requested policy. An unavailable enforcement mechanism is an error, not a reason to retry on the host.

Structured capabilities still need driver-side validation. A driver that runs an executable or interprets untrusted code must restrict that execution too. A trusted host's MCP installer is an example of a separate operation with an explicit confirmation, not a reason to elevate an Agent's shell.

## Implemented and checked

- Linux inspection mode reads the workspace and system runtime, writes private scratch, and has no direct network by default. Named credential variables are filtered even when passed through process or session inputs; this is not a guarantee that arbitrary variables or workspace files contain no secrets.
- A plain TUI `/new` inherits its Environment and Workspace. `/new inspect` uses the same location, removes inherited write and network exceptions, and selects the read-only profile.
- Child Actors inherit the Environment binding. Child grants cannot add, remove, or alter untyped extension constraints.
- The cross-process lifecycle test parks a pending write, restarts the daemon, verifies the same approval is still open, then completes the original write once. It verifies duplicate approval is rejected and that the approval does not confer a process grant.

## Remaining gates

| Stage | Acceptance gate |
| --- | --- |
| Backend parity | Verify the same policy against actual Local and Podman/Docker workers. A restrictive session must refuse execution when the backend cannot enforce it. An externally supplied container must not be advertised as isolated solely because it exists. |
| Controlled egress | Verify shell has no direct route while a separately authorized package fetch can succeed. The broker must identify the actor and call, enforce DNS/IP/redirect boundaries and limits, and keep credentials out of process environment and responses. |
| Product profiles | Expose a broker-backed `dev` only after package tooling works with the approved egress route. Expose `auto` only once Duya can provision and verify an isolated container and independent worktree. Keep `host` explicitly unconfined; do not claim a shell command can be reliably categorized as safe by inspecting its text. |
| Platforms | Validate native backends and target enforcement independently. Local Linux results are not macOS, Windows, or SSH results. |

The existing `network_hosts` list restricts the structured `/net` driver and
isolates direct process networking. It does **not** proxy package managers or
generic shell HTTP. Allowing a domain alone is not a data-loss boundary: an
otherwise allowed host may accept uploads. Use a narrower package-fetch policy
before changing the everyday `workspace` experience.
