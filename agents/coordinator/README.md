# @duya/agent-coordinator

Long-lived Project Coordinator harness (`duya-coordinator`) and isolated worker (`duya-coordinator-worker`) built strictly on top of the public `@duya-ai/harness-sdk` and `@duya-ai/protocol` packages.

## Architectural Boundaries

- **Agent layer only**: `@duya/agent-coordinator` never imports `@duya/client` or `@duya-ai/client-sdk`, never modifies Rust Kernel internals, and never reaches into `@duya/agent-coding` internals.
- **Single source of truth**: All project state lives in the Kernel checkpoint (`control_state`) and ledger. Workspace Markdown files under `coordinator/` are pure deterministic projections derived from committed checkpoints:
  - `coordinator/plan.md`: goal, phase, wave, and task DAG checklist.
  - `coordinator/status.md`: task states, attempts, child actors, and Fail-Closed reconciliation evidence.
  - `coordinator/memory/context.md`: shared project memory mounted **read-only** at `/memory` for all spawned workers.
- **Pluggable policy (`CoordinatorPolicy`)**:
  - Slice 1 ships `ScriptedPolicy` (zero API keys, deterministic brief execution and chaos testing).
  - Slice 2 plugs in `LlmPolicy` against the exact same `duya.coordinator/v1` protocol and state machine.

## Start from the TUI

Run `duya` from the project directory. Press `←` from an empty composer or
run `/sessions`, select `duya-coordinator` with `←/→`, then press Enter to
resume a session or `n` to create one.
For direct startup, use `duya tui --harness duya-coordinator --cwd <workspace>`.
The Coordinator adds its project views and commands through its plugin manifest;
the terminal shell supplies shared commands. The
[contracts guide](../../docs/harness-contracts.md) explains worker delegation.

A CLI worker uses Kernel process capabilities and pauses on a pending approval.
A worktree separates task files; it does not replace a process sandbox. The
worktree is reviewed, applied, or cleaned through explicit Coordinator
operations; it is not automatically merged when a worker reports completion.

## Protocol (`duya.coordinator/v1`)

### Inbound Messages
- `project.start`: initialize project goal, initial `memory_notes`, and task DAG.
- `project.message`: append tasks, add memory notes, or cancel in-flight tasks on a long-lived project.
- `project.resolve`: resolve a `needs_human_reconcile` or `blocked` task (`accept_existing` | `retry` | `abort`).
- `task.progress` / `task.question` / `task.result`: worker-to-coordinator updates with deterministic `attempt` Fencing.

### Deterministic Keyspace
- `spawn:{project_id}:{task_id}:a{attempt}`
- `wait:{project_id}:w{wave}` (persisted in `active_wait` and reused across restarts until the wait advances state)
- `task:{task_id}:a{attempt}`
- `receipt:{project_id}:{task_id}:a{attempt}`
- `effect:{project_id}:{task_id}:a{attempt}:{op}`
- `proj:{project_id}:{file}:v{version}`

## One-Command Chaos Demo (Zero API Keys)

```bash
npm run build:packages
npm run kernel:build
node scripts/run-coordinator-demo.mjs
```

The demo runs 4 deterministic beats against a real temporary `duya-kerneld`:
1. DAG scheduling, Markdown projection (`plan.md`, `status.md`, `memory/context.md`), and deterministic verification gate.
2. Worker `SIGKILL` mid-side-effect on `/ext/mock-pr:create_pr` -> Kernel `UNKNOWN` -> restart -> read-only `get_pr` probe -> `recoverEffect("confirmed_settled")` -> asserts exactly 1 PR created.
3. Coordinator `SIGKILL` while in `actors.wait` -> restart -> reuses identical `wait` correlationId without re-spawning -> converges cleanly.
4. External file tampering -> Fail-Closed `needs_human_reconcile` with hash conflict evidence in `status.md` -> `project.resolve` unblocks and converges.
