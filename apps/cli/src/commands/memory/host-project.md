# Opt-in project memory for a new Coding run

Use the ordinary foreground CLI to mount the scoped Memory Provider without
running `memory serve` or binding an Actor ID manually.

1. Create `$DUYA_DATA_DIR/memory/` (default data directory `~/.duya`) with mode
   0700, outside the checkout. Initialize `memory/<project-id>.sqlite` with mode
   0600 using the scoped store ID from the exported
   `scopedStoreId({ kind: "project", owner, project })` helper in
   `@duya/agent-dreaming/scope`. Existing memory commands can populate and approve
   the notes in that store.
2. Write owner-only `$DUYA_DATA_DIR/memory-projects.json`; for example:
   `{"projects":[{"id":"alpha","owner":"local-owner","workspace":"/home/me/code/alpha"}]}`.
   An exact canonical workspace match is required.
3. Run `duya run --cwd /home/me/code/alpha --memory-project alpha --prompt "Look up our verification convention."`

Only this fresh read-only Actor receives approved memory lookup grants
(`wiki`, `page`, `note`), configured inference, and read-only project files.
It does not inherit process, MCP, child Actor, or unrelated service grants.
The approved version is pinned per run, with live revocation. Existing actors,
automatic context injection, and true transcript import are not enabled.

The foreground mount is exclusive. Normal exit and handled termination unmount
and clean up the private socket. Subsequent runs mount afresh, including after
a Kernel restart. A concurrent/manual provider is not displaced. If an unhandled
kill leaves a stale registration, the CLI fails closed; restart the owning
Kernel rather than assuming an existing mount belongs to this invocation.
This foreground path is not a background Provider supervisor.
