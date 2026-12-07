# Dreaming: project memory and isolated reflection

Use Node 22.13+ with its built-in SQLite and type stripping. The
standalone Batch A command and the file-based inputs to Batch B accept
synthetic fixtures. See the [host project guide](../../apps/cli/src/commands/memory/host-project.md)
for manual exports from closed Coding sessions and automatic exports from stable idle sessions.

From the repository root:

```sh
DB="$(mktemp -d)/memory.sqlite"
memory() {
  node --experimental-strip-types apps/cli/src/commands/memory/local.mjs \
    --db "$DB" --project duya-fixture --json "$@"
}
memory run agents/dreaming/fixtures/pitfall.json
memory review <candidate-id>
memory apply <candidate-id> <candidate-digest> <base-version> <revocation-epoch>
memory show
memory show 1
memory rule set releases.checks "Run the installer smoke test."
memory revoke source pitfall context
memory revoke entry <entry-id>
memory rollback 1
```

Pass exactly the review's four values to `apply`. Repeating the exact approval
returns its original receipt, including when a new revocation has subsequently
changed the effective view. To resolve a conflict with a user rule, issue an
explicit `rule set` and generate a fresh review. Conflict rows never write to
memory, even when other changes in that candidate are published. Independent CLI
processes serialize writes with SQLite `BEGIN IMMEDIATE`.

Reusing the same logical memory key across evidence windows preserves its ID;
an entry tombstone blocks it across recomputation and historical views. It does
not infer semantic equivalence of different keys. Source revocation is distinct:
all rows depending on the source exit effective reads. A later extraction with
only remaining inputs can propose a clean replacement. It does not rewrite
history, erase older database bytes or imply physical erasure of WAL/backups.
Rollbacks only restore still-effective dream entries and never revert user rules.

The extraction cache is keyed by the normalized window and extractor version;
the diff cache additionally binds the head and revocation epoch. Cache keys are
not approvals. Review digests bind the actual proposed patch as well as the
project, head and revocation epoch.

```sh
npm ci
npm run -w @duya/cli build
./node_modules/.bin/tsc -p agents/dreaming/tsconfig.json
npm test -- agents/dreaming apps/cli/src/commands/memory
```

## Published Markdown views

SQLite is the source of truth. After committing `apply`, `rule set`, either
`revoke` command or `rollback`, the CLI rebuilds the approved Markdown view.
`duya memory --project <id> render` reports and regenerates the canonical
`$DUYA_DATA_DIR/memory/<id>/published/` view. Standalone commands using an
explicit `--db <file>` publish to `<file>.view/published/`.

The renderer writes a private sibling directory, atomically switches the
`published` symlink and removes old generations. `MANIFEST.json` records the head,
revocation epoch, summary truncation, approved entry count and SHA-256 for every
Markdown file. Readers crossing a concurrent publication can retry using the new
manifest. If a process dies between the SQLite commit and the filesystem switch,
run `render` to refresh the view. A new opted-in Coding session also refreshes
from SQLite before reading `summary.md`.

`MEMORY.md` links to user rules, Wiki pages and notes. The 60-line, 4096-byte
`summary.md` reserves space first for user rules, then lists Wiki, pitfalls and
conventions, and scoped statuses. It references approved entry IDs for on-demand
reads and always reports omissions. Pages stamp the active version and epoch.
Do not edit generated files to update memory. Use the review and approval
workflow or the explicit user rule command.

## Batch B: real Kernel, Linux only

Build with Node 22 and npm workspaces. For `duya memory run`, start a current
`duya-kerneld` separately and pass its local Unix socket (or use the default
`DUYA_KERNEL_SOCKET` / `<data-dir>/kernel.sock`). The command does not start the
Coding host, load model providers, or require API credentials.

```sh
node apps/cli/dist/index.js memory --db "$DB" --project duya-fixture \
  --kernel-socket /path/to/kernel.sock run agents/dreaming/fixtures/pitfall.json
```

Use the same `review / apply / show / rule / revoke / rollback` subcommands,
with `node apps/cli/dist/index.js memory ...` in place of the standalone entry.
Only `run` or an explicitly loaded Kernel test needs a socket. `run` with no
cache misses also avoids contacting the daemon.

**Sandbox entry.** The Host registers a content-addressed template as
`isolated_command` with the absolute, resolved Node executable and
`["--input-type=module","--eval", "<bundled ESM>"]`. esbuild embeds the workspace
Harness SDK at build time; the argument must fit 96 KiB. Kernel's existing
bubblewrap wrapper puts the executable at `/harness`, the harness-only socket
at `/kernel.sock`, allows the existing read-only system-library mounts and
creates private temp/process/network views. No script path, node_modules,
project, database, or control socket is OS-mounted. The sole virtual mount is
the job's protected snapshot directory at `/dream-input`, mapped by Kernel
VFS with `read_only` and one `/fs:read` grant for
`/dream-input/snapshot.json`. There is no fallback to `command`. A missing or
incompatible Node/bwrap installation fails the job rather than broadening access.

**Durability.** Preparation is a short read transaction; cache misses are sent
to the Actor outside SQLite and completed windows are checkpointed. A root
Actor returns exactly one bounded, versioned entry in its terminal commit, not
`terminal_result`. The CLI requires a final `ACTOR_TERMINATED` journal event with reason
`terminal_commit`. Kernel also sets `kill_requested` during normal cleanup,
so that flag alone does not identify a failed run. The CLI verifies ownership, entry count,
run key, byte/item limits and full provenance before staging. The staging
transaction rechecks the revocation epoch and records the completed intent
with the cached extraction and candidate. User review/publish is separate.

`PREPARING` never retries an ambiguous spawn. If its owner is still alive the
CLI asks the caller to retry later. Otherwise a unique matching root Actor may
be adopted; an absent or ambiguous result becomes `NEEDS_INVESTIGATION`.
`SPAWNED` resumes the recorded actor and uses the run key to deduplicate mailbox
admission. Template registration is refreshed after reconnect because Kernel's
template map is in memory. Changing the worker bundle, Node executable or
Kernel data directory while a job is in flight is not a supported upgrade path.
This is deliberately not an exactly-once root-spawn claim.

### Fedora acceptance

Requires Linux with functioning Unix sockets and bubblewrap network/process
isolation, Node 22.13+ and a `duya-kerneld` built from this repo revision. Install
`bubblewrap` through the OS package manager if absent. From the repository root:

```sh
npm ci && npm run -w @duya/cli build &&
cargo build --manifest-path kernel/Cargo.toml -p kerneld --bin duya-kerneld &&
DUYA_KERNELD_BIN="$PWD/kernel/target/debug/duya-kerneld" \
  node --test apps/cli/src/commands/memory/fedora.e2e.mjs
```

The runner creates its own temporary daemon and synthetic data; it does not
attach to the user's running Kernel or send remote network traffic. No sudo
and no production state are needed. The core cases exercise spawn/replay and
uncertain-intent recovery, publication replay after process death, same-policy
isolated fixture denial checks, and size/count rejection at worker and Host. Regression cases additionally
reject a candidate committed before an external kill and inject a SIGKILL
after window 1 to prove a new lease only processes windows 2 and 3.
Failure is nonzero; the runner does not skip unavailable facilities. The
explicit test variable `DUYA_DREAMING_TEST_FAULT` can kill only the CLI process
under test at `after-preparing`, `after-spawn-before-ledger`, `after-spawned`,
or `after-commit`. Do not set it during normal use.

## Experimental four-layer hierarchy (opt-in)

This is the local userspace adaptation of [Anthropic's memory hierarchy](https://www.anthropic.com/research/components-of-agent-memory).
Current master supports deliberately authorized manual exports and opt-in,
host-driven automatic checks; see the [project memory workflow](../../docs/project-memory.md).
The standalone fixture commands below do not enable real imports,
scheduling, or default injection.

| Layer | Duya interface | Scope |
| --- | --- | --- |
| Evidence / searchable traces | `memory trace <sanitized-synthetic.json> <query>` | Fixture search is explicit. Real Coding evidence is available to authorized reflection after host-side export; revocations filter reads. The real sanitized transcript is not copied to disk by this workflow. |
| Notes | `memory run` or `memory reflect`, then `review` / `apply` | Existing versioned SQLite review workflow; later evidence can supersede a stale note, and an explicit user rule cannot be overwritten. |
| Wiki | `memory wiki [query]`, `memory page <topic> [offset]`, `memory note <entry-id>` | Topic navigation plus reviewed cross-session summaries under `wiki.*`; model-proposed semantic links are grounded in inspected notes. |
| Startup context | `duya run --memory-project <id>` | Frozen, bounded `summary.md` from the approved head. The older manual selector remains available through `memory promotion` and `memory context`. |

The library exports `openMemoryHierarchy(approvedViewSource, project, version?)` for a
consumer that already has authorization to read a project’s approved notes. It pins the
version and re-reads revocation state on each access. It is not itself an authentication
or cross-process transport mechanism. Version selection at the CLI uses `--version`
for hierarchy reads; a previously issued startup context cannot be remotely recalled.

### Runtime and foreground memory

- `runtime/dispatch.mts` owns existing isolated extraction, runtime recovery, and terminal receipt checks.
  `runtime/reflect.mts` runs a bounded reflective Actor; the reusable scheduler lives in Dreaming and the CLI supplies its lifecycle adapter.
- `memory reflect <synthetic-input.json> <kernel-model-profile> [goal]` uses an installed
  Kernel model profile, not an HTTP call from CLI. The Actor gets only the selected model
  and per-job memory tool actions; no network, transcript file, or database mount.
  The actor searches and reads evidence, compares published notes and stages cited notes,
  conflicts, scoped corrections, or Wiki syntheses. Kernel state records a receipt rather
  than the generated note. A host validates exact quotes, inspected note digests, approval
  epochs and scope. Revocation invalidates an active reflection session: live
  provider reads check the current epoch and the worker checks again before
  each model call. This cannot recall data already sent or cancel a model call
  already in flight; a fresh reflection session is needed after revocation.
  Citation validation does not prove truth: the operator makes the
  final semantic judgment. Reflection checkpoints store only reference IDs and
  projection digests, not model context or evidence text. On worker restart,
  the Provider rehydrates those projections from its authorized sources.
  The stage receipt is written atomically with its candidate, so a replacement
  worker can finish without asking the model to stage it again.
- For a fresh foreground Coding session, [`duya run --memory-project`](../../apps/cli/src/commands/memory/host-project.md)
  can mount approved memory from a host-owned project policy without manual Actor-ID setup.
  It remains opt-in, read-only and scoped to the exact authorized workspace; do not treat this
  foreground reader as a background supervisor. Auto-Dreaming is a separate opt-in controller path.
- `memory serve <operator-bindings.json>` registers the scoped UDS Provider. It accepts
  explicit `actor_id`, optional `version`, and, for the experimental fixture lane,
  `evidence_path` and `allow_proposal`. This file is written by the operator, not by
  Coding. To opt Coding in, grant exact resource `/ext/memory/project` actions
  `wiki,page,note` and optionally `trace,propose`. No default grant and no model-side
  selection of another actor, project, version or host path. Propose stages a note
  anchored to the permitted evidence collection; it never publishes.
  A long-lived host can pass its already registered binding map to
  `runReflectionActor` so both harnesses share one Provider.
- `governance/scope.mts` derives separate store identities for user, agent, workspace
  and project, including owner identity. Bind scope at the trusted host. There is no
  automatic cross-scope inheritance/aggregation or identity discovery.
- `storage/versions.mts` retains existing full version bases, writes only changed
  or removed records between periodic checkpoints, and supports targeted historical
  note reads. Wiki discovery currently still scans the effective version. Run transitions
  live in `runtime/ledger.mts`; candidate review and revocation remain transactional
  in the store facade.

### Retention and safety

Revocation is immediate for subsequent reads of current and older versions, not
guaranteed physical deletion. Completed and confirmed failed jobs' disposable synthetic
snapshots are removed; ambiguous or resumable snapshots remain for diagnosis or recovery.
Real Coding reflection reconstructs its sanitized evidence in memory. Source
revocation filters subsequent reads and invalidates pending review. Physical
erasure across SQLite/WAL, Kernel journals, original sessions and model-host
retention is outside this workflow.
Startup context remains opt-in and already returned context cannot be recalled.

### Reproduce the layered smoke test

After building on a machine with a local OpenAI-compatible model server (configured by
`DREAMING_SMOKE_PORT`, `DREAMING_SMOKE_MODEL`, and `DREAMING_SMOKE_MODEL_REVISION`):

```sh
npm run -w @duya/cli build
node agents/dreaming/eval/hierarchy-smoke.mjs > hierarchy-smoke.json
```

This older evaluation-only smoke exercises CLI subprocesses and the legacy offline selector with a temporary DB, two conflicting historical versions,
operator-approval fixture assertions, a source withdrawal, Wiki linking, and a strict
startup budget. It includes three model-answer cases under no memory, raw transcript,
and hierarchy, only as a smoke test. No real Coding data, human approval timing, or
statistically significant quality claim is inferred from this run.

The host integration test uses the real CLI and Kernel and a scripted model
endpoint. It covers concurrent reader bindings, manual preview and reflection,
revocation, automatic collection from a parked session and explicit publication.

```sh
DUYA_KERNELD_BIN="$PWD/kernel/target/debug/duya-kerneld" DUYA_REQUIRE_MEMORY_HOST_E2E=1 \
  npm test -- apps/cli/src/commands/memory/host-project.e2e.test.ts
```

### Reflection recovery and Provider ownership

The CLI prints the assigned reflection Actor ID to stderr. If the CLI controller
stops unexpectedly, call the same `memory reflect` command with the same
authorized evidence file, profile and goal, adding `--resume-reflection <actor-id>`.
This binds an existing Actor; it does not spawn another one. A live controller
keeps exclusive ownership. Explicit recovery can remount only the abandoned
standalone endpoint for that Actor, never the shared memory Provider. The Actor's
opaque context digest binds job key, project, source windows, pinned head,
revocation epoch, goal and model profile. Resume also checks the template
identity. If data, policy or bundle changes, or the Actor has already exhausted
its retry limit, start a different job explicitly; nothing auto-widens grants.
Recovered terminal receipts are accepted only after a valid terminal commit
and current staged review metadata have both been verified.

Model execution prior to a committed step may be uncertain or repeated after a
worker failure. Progress checkpoints prevent re-running completed model steps,
and stage retries return the same durable candidate rather than creating a new
one. An already transmitted model request can't be recalled on revocation.

## Automatic reflection lifecycle

`src/auto/scheduler.mts` owns the decision order and calls the existing
Reflection Actor with a frozen Coding plan. The host supplies an actor reader,
model authorization, dispatch credentials and lifecycle signals through a port.
The Kernel supplies Actor execution, provider connection ownership and local
model admission. The CLI host currently implements the adapter. The Reflection
Actor uses the same evidence read, citation checks, revocation checks, and
receipt format as manual reflection.

For automatic runs, the Coding adapter authorizes a canonical workspace,
excludes children and forks, and compares status, checkpoint and channel
sequence before and after pagination. Each complete turn is a stable segment.
A frozen cutoff records the largest included sequence and the segment IDs.
Appending new turns does not change prior segment bytes or hashes. Exports
respect the current checkpoint branch and existing record and byte budgets.

`dream_runs` tracks the execution identity and Actor. `auto_dream_runs` tracks the
lease, pinned head, revocation epoch, input digest, cutoff and review outcome.
Claim and final staging use immediate SQLite transactions. The extraction
index persists source and window fingerprints in the existing cache tables;
the sanitized text lives in the controller. Cache hits cannot stand in for
reflection. Candidate staging occurs only after the isolated Actor's
terminal receipt has been validated. The transaction rechecks the lease,
head, epoch, authorized route and input fingerprints. No completion call runs
inside a SQLite transaction.

Routine cancellation and process loss use different paths. Live controllers
cancel and unmount their own connections. After a crash the lease times out,
the provider mount follows its connection, and the next check retires any
orphan Actor before retrying the outstanding evidence. An interrupted automatic
batch starts a new Actor. Manual reflection still supports explicit checkpoint
recovery. A completed Worker receipt with a lost controller is not a publish
commit or an automatic consumption acknowledgment.
