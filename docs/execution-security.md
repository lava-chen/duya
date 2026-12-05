# Execution security: boundaries and acceptance gates

## Three distinct boundaries

1. **Capability authorization** decides whether an Actor can invoke a resource and action with specific arguments. An eligible operation can wait on a persisted approval. Approval authorizes that operation, not a new grant or a broader shell profile.
2. **Process confinement** applies to opaque commands. It determines filesystem access, direct networking, and the environment passed to the process. It does not replace capability authorization.
3. **Execution backend** enforces the confinement on the target. A transport or a pre-existing container is not proof that it enforces a requested policy. An unavailable enforcement mechanism is an error, not a reason to retry on the host.

Structured capabilities still need driver-side validation. A driver that runs an executable or interprets untrusted code must restrict that execution too. A trusted host's MCP installer is an example of a separate operation with an explicit confirmation, not a reason to elevate an Agent's shell.

## Implemented and checked

- Linux inspection mode reads the workspace and system runtime, writes private scratch, and has no direct network by default. Exec inherits only a fixed baseline of environment variable names. Explicit custom inputs require a named grant; recognized credential variables are still rejected there. This does not prevent an authorized process from reading credentials stored in an otherwise readable file.
- A plain TUI `/new` inherits its Environment and Workspace. `/new inspect` uses the same location, removes inherited write and network exceptions, and selects the read-only profile.
- Child Actors inherit the Environment binding by default. A workspace/dev Actor can explicitly create a read-only, offline child. Wider transitions and untyped extension-constraint bypasses are rejected.
- The cross-process lifecycle test parks a pending write, restarts the daemon, verifies the same approval is still open, then completes the original write once. It verifies duplicate approval is rejected and that the approval does not confer a process grant.

## Local dev egress

Use `/new dev` in the Linux TUI. It starts in the current workspace, with
workspace writes, a private scratch/cache, and filesystem reads limited to the
workspace and system runtime. It uses a fixed list of public npm, PyPI, and
Cargo registry hosts; an existing narrower hostname list is respected. The
default `/new` still inherits the active binding and does not select dev.

Each Exec gets an authenticated Unix socket scoped to the session Actor and
invocation. Linux mounts only that socket into the sandbox. Bubblewrap leaves
the sandbox in a private network namespace; the bridge listens on its loopback
interface and supplies `HTTP_PROXY`, `HTTPS_PROXY`, and
`NO_PROXY=localhost,127.0.0.1` (and lowercase variants). It does not export
the broker credential to the executed command. The loopback listener, tunnel
tasks, socket and temporary directory close on normal completion or cancellation.

The proxy handles HTTP GET/HEAD on port 80 and HTTPS CONNECT on port 443.
The proxy and structured `/net` share exact hostname and public-address
checks, with DNS resolved by the host and the checked addresses used for the
connection. Bare IPs and private or reserved DNS answers are rejected in
allowlisted mode. Denials emit structured `duya::egress` logs with actor, call,
destination and reason, without request bodies or credentials. CONNECT is
opaque TLS, not a method-, path-, upload-, or content-level allowlist.

Use a host resolver that returns public addresses for approved registries.
For example, Clash/Mihomo Fake-IP answers in `198.18.0.0/15` are correctly
rejected. To test on such a host without changing its settings, use an isolated
test mount namespace with real DNS answers for the registry. Run the live
`DUYA_LIVE_EGRESS_TEST=1 npx vitest run apps/cli/src/tui-dev-egress-e2e.test.ts`
gate (requires a built kernel, Linux, bwrap, curl and registry connectivity).

### Optional trusted upstream proxy

Set `DUYA_EGRESS_UPSTREAM_PROXY=http://127.0.0.1:7890` in the environment
of a freshly started Kernel to use a local Mihomo/Clash HTTP or mixed port.
An explicit HTTPS upstream uses normal TLS certificate verification. Plain
HTTP is accepted only for a loopback upstream. Credentials in this setting
are not supported, and it is not added to job environments.

Kernel still authorizes the named HTTP or CONNECT destination before handing
it to the configured upstream. It never hands the upstream bare IP requests
or non-allowlisted names. Only the explicitly trusted upstream resolves
allowed names in this mode; it must enforce its own address policy. There is
no fallback to direct access. Without this setting, the original checked DNS
answers and private/reserved-range denial still apply. Existing daemons do
not pick up new boot settings when another TUI attaches.

## Third batch: container acceptance gates

- A container backend must reuse the same Kernel-owned policy and broker,
  not open ordinary container networking or create its own policy. Mount only
  the job's authenticated Unix socket, not its host directory, use an
  in-container loopback bridge, and verify that no other route is reachable.
- Check actual Podman/Docker workers with a separate worktree and isolated
  storage. Socket lifecycle, cancellation, mount placement, and absent broker
  must fail closed. Expose `/new auto` only after those acceptance tests pass.
- Validate macOS, Windows, and SSH independently. Linux results do not imply
  enforcement on those platforms. An existing container alone is not a
  security guarantee, nor can a host-shell command be made safe by inspecting
  its text.
