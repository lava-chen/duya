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

## Auto: isolated source and an OCI job

Use `/new auto` from a local Git checkout on Linux. Set
`DUYA_AUTO_IMAGE=sha256:<full-local-image-id>` before launching the TUI.
Duya never pulls a tag on behalf of a job. The image must be trusted and
contain a shell, `/usr/bin/env`, `/usr/bin/timeout`, and a runtime compatible
with the Duya bridge binary. Set `DUYA_AUTO_RUNTIME=docker` to select the
Docker CLI instead of the default Podman runtime.

The TUI pins committed `HEAD` and exports it with Git into a fresh owner-only
directory in `~/.duya/auto-workspaces/`. The source is never mounted. Staged,
uncommitted and untracked changes, Git administrative files, and submodule
worktrees are not copied. This is an export rather than a linked worktree:
Git metadata can contain hooks, configuration and paths back to the main
checkout. The job cannot commit or merge into the source repo. Auto retains
the exported directory for host-side review; only its containers and network
endpoints are disposable.

A managed job uses the same compiled Kernel policy as local dev: isolated
workspace writes and allowlisted proxy egress. OCI jobs start with no network,
a read-only root filesystem, no added capabilities, private scratch and one
dedicated workspace mount. Rootless Podman uses keep-id and applies SELinux
mount labels only to disposable broker material and the isolated export,
never to the main worktree. Fedora also confines the broker listener socket so the
private SELinux-labelled UDS can be reached without disabling enforcement.
The authenticated per-job UDS is the only upstream path. A failed proxy or
container launch never falls back to host execution or direct networking.

Workspace process and file operations use the scope of the isolated export.
Before mounting, Duya checks the export against the read-deny policy and
refuses a snapshot containing protected paths such as a committed `.env`.
Calls that cross the host boundary, including host MCP operations, keep their
approval requirements. Do not copy an auto session's paths into a command
running on the host unless you intend to review or apply that export.

### Real acceptance

Run `DUYA_LIVE_AUTO_TEST=1 npx vitest run apps/cli/src/tui-dev-egress-e2e.test.ts`
with a built Kernel, an installed runtime, the configured image, and registry
connectivity. The smoke uses real npm requests and checks that writes are
isolated, no Git metadata or host credentials are visible, non-allowlisted
and direct connections fail, and the job leaves no container or proxy socket.
A separate native gate (`kernel/scripts/run-managed-container-e2e.mjs`) checks
host approval and cleanup on cancellation and after killing and restarting the
daemon. A per-job lease watchdog removes only the owned container and private
broker directory if the daemon dies; it does not prune the runtime.

The native gate is validated with Fedora Rootless Podman and SELinux Enforcing.
Docker CLI arguments are implemented, but Docker requires independent runtime
acceptance. Linux results do not imply macOS, Windows, or SSH enforcement.
