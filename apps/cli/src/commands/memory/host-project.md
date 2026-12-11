# Opt-in project memory for a new Coding run

The local operator maps a project ID and owner to one canonical workspace. Put
this mapping in `$DUYA_DATA_DIR/memory-projects.json` (the default data directory is
`~/.duya`). Set the file mode to 0600. Keep existing project rows when adding one.

```json
{"projects":[{"id":"duya","owner":"local-owner","workspace":"/home/lavachen/Projects/duya"}]}
```

Use a CLI built with Dreaming support. From the authorized workspace, run:

```sh
duya memory --project duya init
duya run --memory-project duya --prompt "Check the verification procedure for this repository."
```

The `init` command creates or opens the scoped SQLite store at
`$DUYA_DATA_DIR/memory/duya.sqlite` and reports the generated directory at
`$DUYA_DATA_DIR/memory/duya/published/`. The model uses the approved version
selected when the Actor starts and receives a frozen copy of the bounded
`summary.md`. An empty approved view contributes no memory prompt. Lookups
through `memory_wiki`, `memory_page` and `memory_note` check revocations on every
call. A summary already given to the model stays in that Actor's prefix. Start
a new Actor to see an updated map.

The pilot resolves the selected Memory Contract before it creates the Coding
Actor. The program runs isolated, with read-only project files, configured
inference and approved memory lookups. Each foreground run has its own
provider binding and pinned version. It closes the one-shot Actor and removes
the template on normal exit; the owning connection releases the provider after
a crash on a current Kernel. Other clients and reflection jobs keep their
own bindings. This command does not yet support resuming a pilot reader.

Protected local Hosts keep a shared execution lease. A verified HTTP-only MCP
owner can serve multiple callers; a stdio owner cannot start while a protected
lease remains. Unknown owners are not accepted. A stdio owner that exits
uncleanly leaves a conservative interlock until an operator verifies the old
processes are gone and clears it during maintenance. This coordinates hosts
using the same data directory; it is not a sandbox for arbitrary other OS
processes or executors from older Duya versions.

## Reflect over explicitly selected sessions

1. Run `duya session list` and select 3–5 `TERMINATED` Coding sessions for
   the authorized workspace. The manual preview requires closed sessions.
   Use regular Coding sessions for evidence; the one-shot Contract pilot does not yet declare a trusted exporter identity. Auto-Dreaming can also use eligible `PARKED` roots. A single export accepts up to 10 distinct IDs. Older sessions
   inherit scope only through the unique owner/project policy for the canonical
   workspace. A recorded memory scope must also match when present.
2. Preview with a configured Kernel model profile. The preview reports the exact
   approved-export digest alongside counts and makes no model calls.
3. Pass the printed digest back explicitly. This permits the selected model
   profile to receive sanitized evidence and relevant approved notes through
   the isolated reflection Actor. Check where that profile sends requests
   before approving. Changes to the effective export invalidate the digest.

```sh
SESSIONS='<closed-id-1>,<closed-id-2>,<closed-id-3>'
PROFILE='<kernel-model-profile>'
duya memory --project duya reflect --from-sessions "$SESSIONS" "$PROFILE" --preview
duya memory --project duya reflect --from-sessions "$SESSIONS" "$PROFILE" --approve-export '<manifest_digest>'
duya memory --project duya review '<candidate_id>'
duya memory --project duya apply '<candidate_id>' '<candidate_digest>' '<base_version>' '<revocation_epoch>'
```

The adapter keeps only completed task turns, text blocks and short tool status
lines. It strips structured attachments and tool payloads, applies deterministic
credential masking and bounds transcripts before reflection. Evidence references
retain the original Kernel Actor and entry IDs. Forks export only turns recorded
by the selected Actor. An oversized complete turn or
export fails with a size error. The preview reports counts and the digest
without printing the transcript.

The CLI holds the sanitized export in memory for the lifetime of the reflection.
There is no transcript snapshot or rollout summary on disk to sweep after a crash.
Explicit recovery requires the same authorized session selection, digest, model
profile and goal plus `--resume-reflection <actor-id>`. A source revocation
invalidates in-flight reads and any pending review using the old epoch. It cannot
recall a model request already sent. Pattern-based masking covers common
credentials. Free-form sensitive information requires operator judgment when
selecting the sessions and model profile.

```sh
less "$DUYA_DATA_DIR/memory/duya/published/summary.md"
ls "$DUYA_DATA_DIR/memory/duya/published/wiki"
duya memory --project duya revoke source '<session_id>' '<entry_id>'
```

Use `${DUYA_DATA_DIR:-$HOME/.duya}` in place of `$DUYA_DATA_DIR` when it is unset.

## Auto-Dreaming

Add an `auto_dream` object to the existing owner-only project row. Auto-Dreaming
starts disabled. Automatic contribution also defaults to denied, regardless of
whether a session can read memory or propose a note. The owner-only
`memory_contribution` policy permits named Harness templates in this workspace
and can exclude specific sessions. Explicitly reviewed manual exports use
their existing, separate selection/approval flow. Give Auto-Dreaming a dedicated profile explicitly registered in
`$DUYA_DATA_DIR/models.json`. For local-only operation, configure the profile in
an owner-controlled `model-services.toml` service with mode `managed` or
`auto-start`, an endpoint that matches the registered profile, and
`max_concurrency = 1`. The Kernel model driver enforces the service endpoint and
serializes inference for its profiles. Resource checks cover foreground Actors
across workspaces on the same Kernel. An independently managed service or a bare
loopback address does not establish local-only authorization.

```json
{
  "id": "duya",
  "owner": "local-owner",
  "workspace": "/home/lavachen/Projects/duya",
  "memory_contribution": {
    "harnesses": ["duya-coding"],
    "excluded_sessions": []
  },
  "auto_dream": {
    "enabled": false,
    "model_profile": "local-reflection",
    "egress_policy": "local_only",
    "min_idle_hours": 3,
    "min_interval_hours": 24,
    "min_new_sessions": 3,
    "max_wait_days": 7,
    "candidate_ttl_days": 30,
    "publish_policy": "manual_review"
  }
}
```

```sh
duya memory --project duya auto status
duya memory --project duya auto enable
duya memory --project duya auto check
duya memory --project duya auto run
duya memory --project duya auto disable
duya memory --project duya auto reject '<candidate-id>'
```

`enable` and `disable` persist an override for the project. `check` reports
eligibility and makes zero completion calls. `run` asks for a check and waits
for the result under the same policy, backoff, resource and review gates.
An authorized CLI or TUI in the workspace signals checks during startup and
while it remains open. A ready candidate uses the TUI shell notice or a CLI
status message. A short-lived CLI may exit before a run can complete.
Closing the controller cancels its job. After a crash the next eligible
controller retires the expired Actor, applies backoff and retries with
unconsumed inputs. Desktop and Web mounting and status UI are pending.

Automatic external inference requires `egress_policy: "approved_destination"`
and the `destination_approval` value from
`duya memory --project duya auto destination`. Inspect the actual provider,
model, account and HTTPS endpoint before copying the digest into the private
project policy. Approval is specific to the project and destination. A
material profile or endpoint change requires a new approval. The dedicated
completion mount pins the selected route and rejects HTTP redirects. The manual
workflow continues to use per-export approval.

A ready candidate appears in `auto status` and can be opened with `review`,
applied with the review tuple, or rejected with `auto reject`. Rejection
consumes that reviewed batch. An expired or stale candidate releases backpressure
and leaves its evidence available to reconsider. A successful empty result
consumes its batch without creating a review. Approved heads and their Markdown
views change only through operator actions.
