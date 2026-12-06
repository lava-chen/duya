# Dreaming: local rules and isolated Kernel batch

A pre-integration experiment. Run on Node 22.13+ with its built-in SQLite and
type stripping. Batch B adds the CLI workspace dependency and a supported
`duya memory` command. The standalone Batch A command only
accepts inputs marked as synthetic v1. **Use manufactured examples, not real
session logs or credentials.** The format marker does not sanitize data.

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
It does not enable automatic ingestion, background recording, startup integration in Coding,
or access to real sessions on an A+B checkout.

| Layer | Duya interface | Scope |
| --- | --- | --- |
| Evidence / searchable traces | `memory trace <sanitized-synthetic.json> <query>` | Operator-supplied fixture only. Existing revocations mask entries. No copy of the transcript is stored. |
| Notes | `memory run` or `memory dream-plan`, then `review` / `apply` | Existing versioned SQLite review workflow; later evidence can supersede a stale note, and an explicit user rule cannot be overwritten. |
| Wiki | `memory wiki [query]`, `memory page <topic> [offset]`, `memory note <entry-id>` | Topic namespaces from note keys, ranked by active text and linked by shared source sessions. Reference-based projections, not model-written narrative pages. |
| Startup context | `memory promotion <entry-id>`, `memory context <approved-promotions.json> [byte-budget]` | Reviewed content fingerprints only. Omits status notes, ignores missing/changed/revoked notes, defaults to 768 UTF-8 bytes and 3 notes. A consumer must explicitly opt in and pass this as context data, never as system policy. |

The library exports `openMemoryHierarchy(approvedViewSource, project, version?)` for a
consumer that already has authorization to read a project’s approved notes. It pins the
version and re-reads revocation state on each access. It is not itself an authentication
or cross-process transport mechanism. Version selection at the CLI uses `--version`
for hierarchy reads; a previously issued startup context cannot be remotely recalled.

`memory dream-plan <synthetic-input.json> <loopback-port> <model-id> <model-revision>`
is an explicit offline consolidation command, separate from the task session. It asks a
trusted **local** model to choose salient evidence IDs from typed fixture observations.
The selector cannot invent facts, keys, or dates. It validates references independently,
reuses the extraction cache, and stages only a candidate. Use a model server actually
running inference on localhost, not a forwarding gateway. Pass a new revision when model
weights or serving settings change. This mode requires provider support for constrained
JSON Schema; the independent selector validation still fails closed.

No CLI operation automatically scans production logs. C1's authorized export and Reader can
be integrated later from their actual API. Unrestricted narrative Wiki synthesis, automatic
recurring consolidation, and automatic promotion are not enabled by this patch.

### Reproduce the layered smoke test

After building on a machine with a local OpenAI-compatible model server (configured by
`DREAMING_SMOKE_PORT`, `DREAMING_SMOKE_MODEL`, and `DREAMING_SMOKE_MODEL_REVISION`):

```sh
npm run -w @duya/cli build
node agents/dreaming/eval/hierarchy-smoke.mjs > hierarchy-smoke.json
```

This exercises CLI subprocesses with a temporary DB, two conflicting historical versions,
operator-approval fixture assertions, a source withdrawal, Wiki linking, and a strict
startup budget. It includes three model-answer cases under no memory, raw transcript,
and hierarchy, only as a smoke test. No real Coding data, human approval timing, or
statistically significant quality claim is inferred from this run.
