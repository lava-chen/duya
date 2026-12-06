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

The memory opt-in keeps the foreground run read-only, with project files,
configured inference and approved memory lookups. The provider lease is exclusive.
Normal exit and handled termination unmount the provider. If an unhandled kill
leaves a stale registration, restart the owning Kernel before trying another
foreground run.

## Reflect over explicitly selected sessions

1. Run `duya session list` and select 3–5 `TERMINATED` Coding sessions for
   the authorized workspace. A `PARKED` actor can still accept messages and
   is rejected. A single export accepts up to 10 distinct IDs. Older sessions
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
