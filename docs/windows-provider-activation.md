# Windows provider activation gate

The installed daemon can now verify its own provider payload using the
read-only `windows-provider-package-self-test` command. It derives the fixed
Desktop or CLI layout from its running executable, checks the expected tuple
(source commit baked at build time, architecture, schema), validates the three
PEs, and hashes the five fixed files. Manifest fields cannot supply paths.
The expected commit is not read from the running process environment. Staged
Windows diagnostics build with that commit and invoke this command after the
isolated installer validates package parity. The command performs no model
work, creates no state or listener, and does not change `Serve`/ `Health`.

This is byte and build-provenance verification, not a signature or a secure
installation-directory capability. Authenticode must be verified separately.
If signed executables are byte-modified after staging, create the final
receipt against the post-signing binaries and retain reproducible provenance.

## What a real activation requires

| Gate | Existing source | Required before enabling Windows Serve |
| --- | --- | --- |
| Trusted roots | `kernel-environment/src/trusted_config/windows.rs` checks an opened file's owner/DACL and rejects leaf reparse points, assuming its parent is already trusted. `kerneld/src/instance_lock.rs` only locks an instance. | Establish a Windows application-private state-root object using opened directory handles. Reject remote/reparse traversal, unauthorized owner or write/delete/ACL rights; protect directory identity and ancestor rename, including during process launch. Accept the documented Windows administrator/system layout only when its policy is actually verified. Never mint trust from an environment switch, ACL-free path checks, or the receipt. |
| Packaged executables | `kernel-local-ipc/src/windows_provider_package.rs` checks files at fixed installed locations; `kernel-host/src/windows_model_bridge.rs` takes a trusted native command. | Resolve fixed paths in the verified package root, lock validated objects against replacement through spawn or use an equally race-safe native mechanism. Check approved publisher/installer provenance in addition to digest, then construct the native command internally; no profile-supplied or PATH-resolved executable. Use the retained Child and owner handles at every process boundary. |
| Config and exact descriptor | `kernel-drivers/src/model_service_routes.rs` bounds and parses `model-services.toml`, maps one exact `/models/<profile>` to each configured route, then `provider/trusted_model.rs` restricts bridge mounts. `packages/client/src/host/{config,account-store,provider-worker}.ts` still read profiles/accounts using ordinary path reads. | Under the retained trusted state root, resolve the exact profile and endpoint from the existing authorized route. Build the `complete` descriptor from checked profile metadata, never from request or worker declarations. Deliver only selected, minimal worker inputs over an inherited private channel after both process identities match. Do not turn environment configuration or a Node reread of mutable profile/account paths into authority. Preserve endpoint checking and reject missing, ambiguous, fallback, or unsupported bindings. |
| Control and actor ingress | Rust `kernel-local-ipc` checks process ownership for private one-shot transport. `kerneld/src/main.rs` deliberately rejects Windows product Serve/Health. JS `packages/client/src/host/daemon.ts` still opens Unix sockets. | Connect an owned protected Windows client ingress to the real `KernelHost` with normal client/actor authorization, credential bootstrap, revocation and lifetime cleanup. Keep Harness impersonation and unrestricted TCP out. Use the actual Desktop/CLI installed clients; `windows-ipc-self-test` and the package check are diagnostic-only. |
| Streaming | Coding defaults to streaming; `provider/trusted_model.rs`, `kernel-local-ipc/src/model_bridge_wire.rs`, and private Node transport currently support nonstreaming only. | Extend the private protocol version with a bounded, ordered stream of delta frames correlated to the admitted call and one terminal receipt, not a second independent workflow. Use bounded frame/aggregate sizes and backpressure across the native bridge and Node worker. Reject wrong call IDs, sequence gaps and duplicate terminals. Termination/revocation must stop admission and late delta publication, close the worker channel or send a correlated stop within the same deadline, and preserve not-sent versus result-unknown across any attempted write. Do not force nonstreaming in a smoke test to report product Coding success. |

Native acceptance on both x64 and ARM64 requires: installed binaries verified,
private state root/ancestor denial and package path replacement tests, actual
authorized invocation through the installed Desktop and CLI with defaults,
unauthorized and wrong-process rejection, bounded streaming and revocation,
and daemon/worker kill/restart without replay. No product startup is enabled by
the package self-test. No package receipt should be interpreted as release
approval.


## Native Windows NSIS packaging

The build-only Windows Desktop packaging candidate workflow explicitly sets
`ELECTRON_BUILDER_7Z_FILTER=BCJ` while building NSIS using electron-builder
26.15.x. Its default ARM64 filter can be unsupported by the installer-time
7z decoder, silently omitting executable files despite an exit code of zero
([upstream issue 9983](https://github.com/electron-userland/electron-builder/issues/9983)).
Use the same environment setting for manual Windows NSIS candidates. Do not
consider the build successful without verifying the installed binaries and
payload against the staged receipt on the matching native architecture.
The packaging-only test is not a product startup or release gate.

## Staged owner transport and private state (activation branch only)

The Windows retained state-root implementation uses ordinary local fixed-drive
paths, verifies every directory handle and its owner/DACL, rejects reparse points
and path aliases, and holds the verified chain without write/delete sharing.
The fresh-root provisioner never modifies an existing root. SQLite uses fixed
children only, after checking the database and sidecars for ordinary canonical
file identity, single hard-link count and private ACL. The exclusive lock
remains until the daemon exits. This policy trusts the current user and Windows
system-administrator principals; it is not a Windows process sandbox.

The new `windows-owner-stdio-preflight --data-dir <new-isolated-root>` command
runs a real daemon child over the existing native owner bootstrap and verified
pipe, checks its state and opens the actual SQLite store. It emits a correlated
health reply through inherited stdio; all capabilities are deliberately empty,
and non-health calls are denied. The hidden child cannot create state without
a verified owner connection. Neither command is normal Desktop Serve, model
invocation, actor transport, package publisher authentication, or user-data
migration. The packaging candidate checks this exact command using the
installed executable, alongside the original fail-closed Serve and uninstall.

Before any product owner activation, retain and verify installed executable
handles (including publisher provenance), replace the Desktop renderer's
WS-only endpoint assumption with private owner IPC, and add a bounded
multiplexed owner helper with exact call/receipt and lifecycle semantics.
Separate the Harness transport and implement actual model streaming,
revocation and restart before declaring any supported actor/provider capability.

The staged helper now supports multiple bounded sequential call/receipt frames
on the same live process pair. Node's `connectOwnedStdioPreflight` holds an
owned child's anonymous pipes, checks correlated receipts and closes on a
mismatch; there is still no admitted streaming/push path.

Desktop Main now has a staged owner IPC controller and renderer adapter. The
controller binds an exact trusted Main-frame generation to the native SDK
client only after the real health preflight checks; navigation, close and
restart revoke that generation, including outstanding receipts. IPC carries
a per-generation identifier and bounded calls, never a pipe name, WS token,
or untrusted launch request. The current route answers only health and
denies every other operation. The normal local Windows startup refuses before
probing an ordinary Unix socket or binding WS, and the renderer likewise
refuses to treat the health-only preflight as an activated product endpoint.

The separate retained-installation primitive (`WindowsInstallRoot` and
`WindowsInstallFile`) applies the same fixed-volume/ancestor identity check
and a read/execute-only policy for untrusted principals. It retains every
verified nested directory and regular single-link artifact handle. Its
native tests attempt path/write/hardlink substitution and run an actual
native fixture image from the checked volume-GUID path while the directory
and file handles remain held. This primitive is not itself a verified
publisher or manifest, and it is not yet connected to provider activation.

A separate `windows-retained-provider-package-self-test` diagnostic combines
the retained-root/file checks with the existing fixed-layout PE, source tuple
and SHA-256 verifier. It reads the manifest and all five payload files via
clones of the checked handles while keeping each original handle and nested
directory alive. The native source test uses copied real architecture PE
fixtures solely for content and path checks; it verifies a changed worker
and untrusted write ACL are refused. This is still not publisher
authentication or a trusted launch approval.

The native model-route reader now takes a `WindowsStateLease` rather than a
path. It opens only the fixed `model-services.toml` child, checks its private
canonical single-link handle, then parses the bounded data once. Only external
routes with no command are admitted by this Windows loader; managed/auto-start
commands and fallback routes are denied. The ordinary path-based Windows
loader remains disabled. This does not read or mount account credentials,
launch a process, contact an endpoint, or authorize model inference.

The actual bundled Node worker now has an explicit private-stdio V2 path,
distinct from the existing Unix socket/env/config worker. It consumes one
minimal direct profile snapshot from the authenticated owner's configure call:
exact resource, profile, endpoint and protocol, with optional fixture/user
credential supplied through the private channel. No mutable profile/account
reads, environment fallback, arbitrary launch path or local attachment
resolution are available in this mode. Account-backed profiles remain gated.

The V2 native bridge and caller use one invocation per worker generation.
They validate contiguous response deltas and one terminal receipt by call ID,
actor ID and actor epoch, with bounded raw frames/aggregate/queues. Wrong
route, sequence, duplicate terminal, disconnect, cancellation or deadline
close the generation; uncertain receipts are not retried. Native owner loss
also stops its worker. Tests use the actual bundled worker and a controlled
local SSE provider implementing the adapter's HTTP protocol, including
revocation/disconnect. This is not a receipt from a real external model API,
nor proof of a productive Windows Harness; trusted host profile/account
snapshot admission, publisher authentication, provider registry/actor lease
integration and installed product startup remain required.

The verified direct-profile snapshot selector reads only the fixed private
`models.json` handle under the same state lease. It requires one exact
profile ID already registered as a route, the explicit matching endpoint,
a supported direct protocol/model, and HTTPS (or loopback HTTP). Duplicate,
missing, mismatched and account-backed/fallback profiles are refused; the
ordinary environment/account selectors are not invoked. Only the selected
minimal profile is serialized into the private configure call, and the type
does not implement Debug or general serialization because it can contain a
credential. Provider registry mounting, actual external model call, actor
lease and supported Harness capabilities remain gated.

### Actor transport diagnostic (not scheduler activation)

An isolated Windows test launches the actual Harness SDK through two
host-owned anonymous standard-stream pipes; the host retains the child process,
binds the verified role to a single already-claimed actor and expected lease
epoch, and never offers a named endpoint or socket fallback. Only
hello/heartbeat/bootstrap/receive/commit are admitted for this diagnostic.
The fixture has no grants and commits an Echo result to the real SQLite
ledger; negative fixtures attempt another actor, a stale epoch, and owner/file
operations. This is not a sandbox or third-party harness authorization.
The normal Serve path stays disabled pending package provenance, production
actor launch / recovery, supported Windows capability policies, exact model
mount admission, and installed Desktop-to-harness validation.

The owned actor diagnostic also exercises actual child termination after the
first durable checkpoint, abandons the exact process claim on failed startup,
reopens the SQLite storage and constructs a new Host, obtains a fresh lease
epoch, and verifies that the acknowledged input is not replayed. This covers
only fixture actor-journal recovery, not model side effects or Desktop recovery.

### Native publisher primitive

The Windows-only verifier takes a retained readable file handle and explicit
approved SHA-256 leaf-certificate fingerprints. It derives the file name from
the live handle, calls WinVerifyTrust with whole-chain revocation checking and
no UI, requires exact success and SHA-256-or-stronger signer evidence, then
pins only the validated leaf signer from the WinTrust state. An empty pin list
or different signer fails closed. No production publisher is configured and
no user trust store is modified. A separate native CI fixture uses temporary
self-signed code-signing certificates on disposable GitHub Windows runners
only; removes them afterwards; and rejects unsigned, tampered, wrong-pin,
and untrusted-signer binaries. No fixture certificate can be published.

Signed executable trust alone cannot authenticate adjacent worker JS or the
provider manifest. The product still needs a publisher-signed manifest/catalog
covering all exact retained payload bytes, approved production pin/credential,
and the gated scheduler/provider integration.

### Exact manifest authentication primitive

A separate catalog verifier authenticates the retained `provider-runtime.json`
bytes against a retained signed catalog. It calculates both a raw SHA-256 and
the Windows SHA-256 catalog hash, requires equality (no excluded data),
selects exactly one matching catalog member, and checks both catalog trust and
membership with the same approved validated signer. The signed manifest can
then bind every listed executable, JS and license file by exact byte digest.
The test-only fixture signs a SHA-256 catalog of opaque JSON and rejects edited
JSON, unsigned catalog, wrong-pin/untrusted signer, and an unrelated signed
catalog. Product launch and final release catalog generation are still gated.

### Retained signed provider launch diagnostic

The checked current-install root can now construct an opaque signed-provider
package proof: retain the catalog and exactly the manifest checked by catalog
membership, validate the exact byte hash and native architecture of each
fixed payload file, and keep all of those file/directory handles through the
native bridge process lifetime. The bridge command is constructed only from
those retained package paths, with no profile-specified executable or
inherited provider credentials.

The disposable native fixture assembles actual daemon/bridge/Node/worker
artifacts, signs only its temporary catalog, verifies that a changed worker
invalidates the proof, selects an exact direct profile from private state, and
streams an actual bundled worker call to a controlled loopback SSE endpoint.
This does not yet mount a model in the real Host registry or prove live model
API use, third-party Harness sandbox support, or installed Desktop product
activation. No production publisher pin or credential is configured.

### Internal exact model registry diagnostic

The Windows registry has a separate host-only model map. It installs no
generic ProviderEndpoint and public Windows provider registration remains
denied. A verified state snapshot supplies one exact model resource with
`complete` only; the trusted callback revalidates the signed retained package
and launches a fresh generation for each dispatch. A verified actor epoch
must be present, and the paid external call must go through the durable
effect ledger (caller cannot downgrade side-effect protection). Lost
terminal receipt is EffectUnknown, with no automatic replay; cancellation
revokes the native stream and kills its generation. Native fixture actor
ingress admits just this exact model alongside the lifecycle, and the usual
actor grant/lease checks still apply. The test drives the actual Harness SDK
with a denied grantless actor and an allowed exact grant, then verifies
streamed output, journal and usage against the controlled provider. Product
Serve, arbitrary third-party Harness sandbox and live model API use remain gated.

### Bounded private owner relay

The native owner stdio relay and actual Node Client SDK now support bounded
multiplexed correlated replies, exact actor watch subscriptions, bounded
early journal events, and actor-scoped ephemeral pushes. Unknown subscription,
wrong actor, duplicate receipt/call ID, reverse call, overlarge frame/backlog
or an overdue call closes the generation; no automatic replay or network
fallback. Exact-only watches intentionally do not admit descendant watches
until lineage verification is separately connected. Current native owner
control remains health-only (no new owner operation permission granted).
The SDK tests mock a correlated watch and verify late unbound push rejection;
native fixture tests cover finite pending/early bounds and out-of-order
correlation. Actual authorized owner watch and Main-to-renderer event handoff
remain next stages.

### Scheduler-owned Windows actor diagnostic

The normal Windows scheduler explicitly does not wake arbitrary persisted
Command/IsolatedCommand or generic warm templates. The dedicated
`windows-runtime-fixture` Cargo feature (not enabled in product builds)
allows a trusted embedding test to admit one exact actor with the diagnostic
template and a host-selected launch function. No mounts/environment or
non-model capability grants are admitted. The actual scheduler claims the
lease and owns the spawned SDK process, and handles exact-epoch termination.
CI asserts an unadmitted arbitrary Command stays CREATED without a lease
while an admitted Echo actor executes and commits; the separate signed
provider fixture uses scheduler-created actors with an exact model grant
versus a grantless negative actor. This is not generic third-party Harness
admission or a Windows sandbox.

### Verified Node runtime launch alias

The native integration fixture found a Windows Node process-spawn
`ERROR_INVALID_PARAMETER (87)` with the volume-GUID executable spelling,
before any configured provider request. Native bridge process creation keeps
the canonical GUID path. Node and the worker may use an ordinary short
fixed-drive spelling only if derived from the retained file handle, validated
against the same canonical volume and file ID through both the local
spelling and system-global `GLOBALROOT\GLOBAL??` drive object, and rechecked
immediately before bridge creation. The canonical file and ancestor handles
stay retained throughout the generation. No arbitrary PATH/drive substitution
or network/device fallback is permitted. Windows documentation notes that a
non-LocalSystem caller cannot define a local DOS name already existing in
the global namespace ([Microsoft naming rules](https://learn.microsoft.com/en-us/windows/win32/fileio/defining-an-ms-dos-device-name)).
Unfamiliar or long ordinary paths fail closed.

### Owner-to-scheduler fixture

The `windows-runtime-fixture` feature additionally exposes a hidden native
owner actor fixture only for diagnostics. Its exact single Echo actor is
created by trusted embedding code, never by a wire-supplied command. Owner
operations are scoped to that actor's exact journal, exact status, and one
idempotent fixed fixture message; no descendant/ephemeral subscription,
unrelated actor, provider registration, or arbitrary actor creation is
admitted. The ordinary native owner endpoint and normal Windows Serve
continue to reject actor authority. The actual Client SDK verifies a
correlated journal receipt from the real scheduler and Harness SDK before
claiming an end-to-end fixture pass.

Main's default Windows owner binding remains health-only. A separate trusted
Main diagnostic binding routes only the fixed fixture actor's status, one
message, and exact journal watch. Main retains the generation and watch
handle; renderer navigation revokes the old generation and cancels receipt
delivery. The preload API filters pushes by session, and the renderer adapter
rejects unknown/late subscription IDs. This is tested with the actual native
owner SDK process and the real Main/renderer adapter; it is not a claim that
the installed Electron UI launches normal product sessions.

### Minimal Windows process boundary proof (not product integration)

The host must not treat a custom JavaScript Harness as confined simply because
its SDK only accepts limited RPC operations. Windows-native direct file,
network and process access must be prevented before admitting untrusted code.
The diagnostic starts with a disposable zero-capability LPAC profile (see
[Microsoft AppContainer launch](https://learn.microsoft.com/en-us/windows/win32/secauthz/implementing-an-appcontainer)).
A fresh copy of native Node and its probe receives only explicit read/execute
access. The parent starts it suspended with a minimal environment, exactly three allowlisted
anonymous stdio pipe handles, and no-child policy, inspects its exact AppContainer SID and zero
capabilities, joins a one-process kill-on-close Job, and checks exact Job
membership before resuming. Some Windows builds return ERROR_INVALID_PARAMETER
for Win32 TokenIsLessPrivilegedAppContainer (class 46). Only this trusted
diagnostic may proceed in that case using the documented LPAC opt-out
attribute and actual access control; no independent LPAC token attestation
is claimed. The same executable/probe first runs unrestricted as a positive
control, then in an ordinary AppContainer that can read an AAP-only file
which must be denied to the LPAC. Actual Node direct reads/writes of
a private test file, loopback TCP to a listening local fixture, direct child
spawn and parent environment leakage are then denied. The test profile and
copy are removed; no firewall/host trust settings or production data change.
This first proof is separate from the production launcher. A real Harness
requires approved artifact staging with retained identity and read-only ACL,
explicit inherited-handle allowlist for the owned SDK channel, token/job
verification per launch, and crash-safe profile cleanup. Unsupported file,
exec and network grants remain denied; no default Windows Serve activation.

The architecture-specific diagnostic matrix (both Windows x64 and ARM64)
isolated two different blockers. With original creation flags, kernel32-only
and dynamic CRT native probes run in both ordinary AC and LPAC. Stock Node
22 runs in ordinary AC, but fails at startup in zero-capability LPAC with
`WSAStartup: 10107`, even for `--version`; this is before Harness code.
`CREATE_NO_WINDOW` fails with `0xC0000142` even for the kernel32-only native
probe, so this is not an application-script dependency. The diagnostic must
not add broad ACLs/capabilities to hide these two separate failures.

The ordinary AC control is a separate profile, not LPAC-equivalent:
Windows verifies the exact container SID and zero capabilities before resume,
and the single-process kill-on-close Job and explicit three-handle stdio
inheritance are verified. It can read ALL APPLICATION PACKAGES-granted files
by design, and the disposable test deliberately demonstrates that fact. Only
private host files with no AppContainer grant, the read-only stage, direct
loopback to the actual test listener, child process attempts, and an explicit
parent environment sentinel are covered by this control, not arbitrary
third-party permissions or headless installation. The loopback test requires
unrestricted pre/post connections to the same listening port and no accepted
connection from the restricted process; a synthetic test timeout is not
treated as proof of denial. Neither profile activates product Serve.


### Selected scope and limitations (native development branch)

The selected minimum Windows process profile is **LPAC with exactly the
OS-derived `registryRead` capability**, not ordinary AppContainer and not
zero-capability LPAC. Stock Node requires Winsock initialization; native
probes established zero-cap LPAC fails before JS, while the exact selected
profile passes both x64 and ARM64. A trusted dedicated invisible-console
broker is required; the restricted child cannot rely on a GUI parent's
nonexistent console or the user's ambient console. No default unconfined
fallback is allowed. `registryRead` is an explicit platform privilege;
it does not imply arbitrary private HKCU key, direct file, network or
process access. The validated native tests cover these exact negative
controls, and the scheduler uses the real Harness SDK and actor lease.

The native private approval store is a fresh-only, single-bundled-mjs
subset of the existing Harness format. It rehashes the exact reviewed
manifest and entry under retained handles, writes the private receipt
last, and rejects disabled, malformed or changed records. Disable is
append-only within this profile; no silent re-enable by removing a marker.
The trusted owner must serialize review/confirmation with native admission,
revoke the receipt's shared launch gate for all associated Actors, publish
the marker durably, and await exact owned generation exit before reporting
stop. A partial marker or import must fail closed. File sync is not a claim
about untested storage power-loss behavior. A separately approved direct
model route is a session capability, not part of the package trust receipt.

Threat boundary: this protects native Kernel state and approved artifacts
from LPAC actors and other untrusted Windows principals, not from malicious
**unrestricted code running under the same Windows account** or OS
administrators. Those trusted principals can modify their own persisted
files when locks are not retained. No durable signature or hostile-account
anti-tamper guarantee is inferred from NTFS ACLs. Main must never expose
native approval/path/grant calls directly to an arbitrary renderer or
remote WebSocket. Product Serve and unsupported capability paths remain
closed until independent installed activation, authority, and recovery
checks pass. Disposable test-publisher signing is not official Authenticode
trust and cannot be included in a public release.

A scoped session review binds one owner-generation, single-use token to
its exact Harness receipt, optional existing Actor and exact configured
model snapshot (including private configuration digest without exposing
credentials). Main confirms the model label/resource/protocol and exact non-secret endpoint; the native
owner revalidates the snapshot before granting `complete`. A changed or
cancelled review cannot admit a session. Raw caller-supplied grants and
unreviewed creation are denied. On owner loss, the generation cancellation
precedes per-receipt launch gates; the sole scoped scheduler is joined and
tracked native leases are reconciled before a clean exit receipt. The
native launch boundary checks cancellation immediately before creating and
resuming the suspended restricted process. Pending owner calls have no
replay on EOF; a lost response is an unknown receipt, not an invitation to
retry a mutation.

Normal stage teardown removes only the four fixed generated files and the
empty exact stage directory, after the last child releases its proof.
No recursive deletion or unrecognized file removal is allowed. Forced
termination/power loss may leave a private stage directory; crash-time
cleanup and profile garbage collection are not yet guaranteed. These
stages never contain model credentials.

Main permits no new owner generation while the previous one is closing.
Native teardown allows 8 seconds for scheduler join and 8 seconds for
tracked Actor exit; the relay waits up to 20 seconds and Main 25 seconds.
An unconfirmed exit requires a Desktop restart, not a silent retry.
Per-artifact disable also cancels before waiting on a claim barrier so a
lease already in preparation is tracked and reconciled before clean stop.

The installed product-shape CI compiles the ordinary scoped owner and
Desktop product build with an exact temporary publisher pin, no runtime
fixture feature, and checks the fixture command is rejected. It uses
only an ephemeral disposable-runner certificate and local controlled
provider, never upload/release assets, commercial trust or live API.

An abrupt Main exit is fenced independently of stdio: the scoped native
relay retains the actual OS creator process handle and compares creation
time before arming a wait. PID reuse cannot retarget the retained handle.
A lost creator terminates only that relay; the native daemon watches its
retained relay handle and revokes the exact owner generation. This is
a lifecycle check, not authentication. The Windows SDK sources are
[PROCESSENTRY32W](https://learn.microsoft.com/en-us/windows/win32/api/tlhelp32/ns-tlhelp32-processentry32w)
and [GetProcessTimes](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-getprocesstimes).
Installed tests distinguish whole-app-tree force-close/reopen and Main-only
native owner loss. The latter may leave Chromium helper processes unrelated
to native ownership; only exact captured helper identities are cleaned up
by the disposable test after native processes independently exit. It does
not claim arbitrary Main-only GUI crash/relaunch recovery.
