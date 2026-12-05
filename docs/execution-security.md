# Execution security: boundaries and acceptance gates

## Three distinct boundaries

1. **Capability authorization** decides whether an Actor can invoke a resource and action with specific arguments. An eligible operation can wait on a persisted approval. Approval authorizes that operation, not a new grant or a broader shell profile.
2. **Process confinement** applies to opaque commands. It determines filesystem access, direct networking, and the environment passed to the process. It does not replace capability authorization.
3. **Execution backend** enforces the confinement on the target. A transport or a pre-existing container is not proof that it enforces a requested policy. An unavailable enforcement mechanism is an error, not a reason to retry on the host.

Structured capabilities still need driver-side validation. A driver that runs an executable or interprets untrusted code must restrict that execution too. A trusted host's MCP installer is an example of a separate operation with an explicit confirmation, not a reason to elevate an Agent's shell.

## Implemented and checked

- Linux inspection mode reads the workspace and system runtime, writes private scratch, and has no direct network by default. Exec inherits only a fixed baseline of environment variable names. Explicit custom inputs require a named grant; recognized credential variables are still rejected there. This does not prevent an authorized process from reading credentials stored in an otherwise readable file.
- A plain TUI `/new` inherits its Environment and Workspace except that a host profile is never recreated without explicit confirmation. `/new inspect` uses the same location, removes inherited write and network exceptions, and selects the read-only profile.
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

Without an upstream, use a host resolver that returns public addresses for
approved registries; Fake-IP answers such as `198.18.0.0/15` are correctly
rejected. To use Mihomo Fake-IP on your existing system DNS, configure an
explicit trusted upstream.

### Persisted execution configuration

Use `execution.json` in the Kernel data directory (the directory selected by
`duya-kerneld serve --data-dir`, normally the host's `~/.duya` or
`DUYA_DATA_DIR`). Keep it owner-controlled and not writable by others. For
example, replace the image placeholder with the full local image ID:

```json
{
  "egress": { "upstreamProxy": "http://127.0.0.1:7890" },
  "auto": { "image": "sha256:<64 lowercase hex digits>" }
}
```

Both keys are optional. `DUYA_EGRESS_UPSTREAM_PROXY` (Kernel startup) and
`DUYA_AUTO_IMAGE` (TUI) override their respective file settings. Restart the
daemon to change the upstream; attaching another TUI won't replace it.
An HTTPS upstream uses normal TLS verification. Plain HTTP is accepted only
on loopback. Do not put credentials in the URL; the setting isn't passed to
jobs. A configured upstream is trusted to resolve and route approved domains.

Kernel checks the exact HTTP/CONNECT destination before sending anything
upstream. Bare IPs and non-allowlisted names are refused; no direct fallback
is attempted. Plain HTTP redirects are returned to the client, not followed
by the Kernel broker. If the client follows one, its next request must pass
the allowlist again.

## Auto: isolated source and an OCI job

Use `/new auto` from a local Git checkout on Linux. Set `auto.image` in
`execution.json` or override it with `DUYA_AUTO_IMAGE`.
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
a read-only root filesystem, `--cap-drop=ALL`,
`--security-opt=no-new-privileges`, private scratch and one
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

### Review, patch, and apply

1. From the auto session, run `/auto review` to open the change summary and
   unified diff. `/auto list` lists workspace IDs; `/auto review <id>` can
   inspect another registered snapshot without entering its container.
2. Press **p** or use `/auto patch <id>` to export a Git patch. Export does
   not modify the checkout, and the private patch remains available even
   after the snapshot is removed.
3. In the matching auto session, press **a** after reviewing the diff,
   then **y** to approve the exact patch or **n** to decline. The Kernel
   approval is bound to the workspace, patch digest, and client connection;
   it expires after five minutes and can be consumed only once. It does not
   create a grant or resume the Agent.
4. The host locks the isolated workspace and recomputes the patch. It refuses
   if the reviewed bytes changed, the source identity or HEAD changed, or
   the source has dirty tracked files or untracked files. If these checks
   fail, export the patch instead; there is no force or auto-merge option.
   Applying puts **unstaged changes in the original worktree**. It neither
   commits nor switches branches, pushes, or rewrites the source index.
   The isolated directory is then removed. The auto session no longer has
   a runnable workspace; switch to a local session to continue.
5. To explicitly discard a snapshot, use `/auto discard <id> CONFIRM`.
   The equivalent standalone commands `duya auto list`,
   `duya auto review <id>`, `duya auto patch <id>`, and
   `duya auto discard <id> CONFIRM` don't require an active TUI.

The baseline and origin are owned by the host and never mounted into OCI.
Review scans the export without following links. Symlinks (including links
already present in the export), hardlinks, special files and Git admin
paths are not accepted. Review is bounded to 64 MiB and 10,000 filesystem
entries per tree. Temporary containers and broker sockets are cleaned up
independently on completion, cancellation or daemon crash; unfinished
snapshots are not auto-applied or discarded. A live managed job holds a
shared workspace lease, including during watchdog cleanup after a daemon
crash. Old snapshots created before baseline registration have no trusted
origin metadata. They are listed and can be explicitly discarded, but cannot
be reviewed as a patch or automatically applied.

### Explicit host sessions

Enter `/new host` to see the warning and `/new host CONFIRM` to continue.
**Host has no OS sandbox**: once an Exec is approved, the process runs with
your OS user's access. Kernel requires operation approval for host
side-effects even if the matching grant says Allow (including Exec, file
writes and external side-effecting driver operations); a Deny is still a
Deny. Child Actors can't upgrade a restricted session into Host. For ordinary
work, prefer `/new dev` or `/new auto`.

### Real acceptance

Run `DUYA_LIVE_AUTO_TEST=1 npx vitest run apps/cli/src/tui-dev-egress-e2e.test.ts`
with a built Kernel, an installed runtime, the configured image, and registry
connectivity. The smoke uses real npm requests and checks that writes are
isolated, no Git metadata or host credentials are visible, non-allowlisted
and direct connections fail, and the job leaves no container or proxy socket.
It also checks the host diff and patch, refuses unapproved, dirty-source,
symlink and Git-admin cases, and validates approved apply and snapshot cleanup.
Use `DUYA_LIVE_EGRESS_TEST=1` for the companion bwrap dev gate.
A separate native gate (`kernel/scripts/run-managed-container-e2e.mjs`) checks
host approval and cleanup on cancellation and after killing and restarting the
daemon. A per-job lease watchdog removes only the owned container and private
broker directory if the daemon dies; it does not prune the runtime.

The native gate is validated with Fedora Rootless Podman and SELinux Enforcing.
Docker CLI arguments are implemented, but Docker requires independent runtime
acceptance. Linux results do not imply macOS, Windows, or SSH enforcement.
