# Project memory and Dreaming (experimental)

Dreaming proposes memory changes; it doesn't decide what the project remembers.
The approved SQLite version is the source of truth. Generated Markdown lets
people browse the result. Coding reads approved memory through bounded tools,
not by opening the database or depending on the Dreaming Harness.

## Try it in one workspace

1. Create an owner-only project policy that maps a project ID to one canonical
   workspace, following the [host project guide](../apps/cli/src/commands/memory/host-project.md).
2. Run `duya memory --project <id> init`. Choose closed Coding sessions
   from that workspace and preview their export. The preview returns counts
   and a digest, not a model request.
3. Approve that exact export for the selected model profile, then run
   `memory review` and `memory apply` using the approval fields from review.
   Inspect the destination before approving an external model; sanitizing
   common credential patterns does not remove every sensitive detail.
4. From the same workspace, start `duya run --memory-project <id> --prompt "…"`.
   This opt-in foreground session has read-only workspace and approved-memory
   access, plus inference. It receives a short, fixed summary when there is
   material to include and can look up Wiki pages and notes on demand.

   The CLI Host for an explicit memory session does not start local stdio MCP
   servers. If another process already owns the shared local MCP provider,
   close that Host before retrying; the CLI cannot verify its process isolation.
   This guard does not disable HTTP connector transports or sandbox unrelated
   programs running under the same OS account.

The default data directory is `~/.duya` unless `DUYA_DATA_DIR` is set.
The database lives at `memory/<id>.sqlite`; look in `memory/<id>/published/`
for `MEMORY.md`, `summary.md`, generated notes and Wiki, and `MANIFEST.json`.
Don't edit generated files as a write path. Use `memory render` to rebuild the
view from SQLite after an interrupted projection update.

## When Auto-Dreaming runs

It is **off by default and is not an OS cron job or a daemon-wide service**.
An authorized CLI/TUI host signals checks while open. Manual `auto check`
reports eligibility without calling a model; `auto run` can wait for one
check under the same policy. It can consider eligible parked root sessions
that are stable and idle, not just terminated ones. It excludes children
and forks, extracts only complete turns, and freezes an incremental cutoff.
The policy gates on idle time, new work, interval, model admission and
pending review. Closing the controller cancels its job.

Local-only Auto-Dreaming requires an explicitly registered profile matched to an
owner-configured serial `managed` or `auto-start` model service. A loopback URL
alone isn't sufficient. External inference needs a separate approval pinned
to the real provider, model, account and endpoint. Both paths only stage
a candidate. Publication is always a human action. Desktop/Web scheduling
and review-status UI are not implemented.

## What recovery and revocation guarantee

- Manual reflection can rebind to an existing job with the same authorized
  inputs, model route and policy. Its Kernel checkpoints carry references,
  not transcript text. An interrupted automatic batch retires its orphan
  and starts a new Actor after its lease/backoff, rather than replaying a
  publish.
- Source revocation invalidates dependent reads and old approvals. An entry
  tombstone prevents restoration through rollback. A previously injected
  summary or already transmitted model request cannot be recalled. This
  is not physical erasure of backups, journals or original sessions.
- Review binds the candidate digest, approved head and revocation epoch,
  and retries with the same approval return the original receipt. Explicit
  user rules are not silently overwritten.

See the [exact CLI commands and configuration](../apps/cli/src/commands/memory/host-project.md)
and [Dreaming internals and verification](../agents/dreaming/README.md).
