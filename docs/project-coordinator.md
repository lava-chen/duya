# Project coordinator example

Status: design for discussion. This document does not add a coordinator, a harness, or a demo script. Implementation waits until this shape is agreed.

The case study is a project coordinator someone can run after building Duya from source. It keeps a plan, splits that plan into tasks, hands tasks to child agents, and continues after a quit or crash. Work that already landed stays landed. The official Coding Agent can be one of those workers. The story a reader meets is the coordinator, not the kernel.

## Goals

- A harness in the same style as the official Coding Agent: its own package, `duya-plugin.json`, and a process entry the kernel starts.
- A durable plan for one software project: the goal, the task list, who is doing each task, and which tasks are finished.
- Delegation to child actors. The default worker is a small task worker in the same package, so the reproducible demo needs no model account. A task can name the Coding Agent (`duya-coding`) when a model is already configured.
- A short crash-and-resume demo a stranger can repeat. After a process is killed, the same files are still there once, and the plan continues from the tasks that are still open.
- A try path that starts from the current source workflow: Node 22, Rust, `npm ci`, and `npm run kernel:build`.

## Out of scope

- Kernel changes, a second scheduler, and a second session store.
- Replacing the Coding Agent, or making the coordinator the default CLI or TUI harness.
- A Desktop or Web UI in the first slice. The Coding Agent's transcript and task cards stay the Coding Agent's.
- A model call on the reproducible path. Model planning can be a later brief. The first brief carries an explicit task list.
- An installer, a hosted service, or an offline mode. Local-first here means `duya-kerneld` and its SQLite state run on the machine. A Coding Agent worker still sends the provider the context that model needs.
- A security or isolation claim. A normal `command` harness is a trusted local process. This example uses the grants and mounts the kernel already enforces. It does not promise an OS sandbox around the coordinator itself.
- Automatic replay of a side effect whose outcome is unknown. The kernel rejects that, and the coordinator should too.

## What the design uses

These are the current surfaces. Names match the tree.

| Piece | Where it is | What the coordinator uses it for |
| --- | --- | --- |
| Harness SDK | `@duya/harness-sdk` | Connect, bootstrap, commit, park, invoke, spawn, send, wait, list, and effect recovery |
| Plugin manifest | `agents/coding/duya-plugin.json` | The pattern for `schemaVersion`, entrypoint, protocol, and resource requirements |
| Coding Agent | `@duya/agent-coding`, harness template `duya-coding` | An optional child worker, started by template name |
| Effect ledger | Kernel spec §8.2–8.3 | One idempotency key per side effect; `SETTLED` returns the cached result; `UNKNOWN` is reconciled with evidence |
| Actor crash recovery | Kernel spec §6 | Unexpected harness exit parks the actor and the supervisor starts it again |
| Client SDK | `@duya/client-sdk` | Only the future demo script, which lives outside `agents/` |

`runAgent` and `runHarnessShell` live under `agents/coding/src/engine/runtime/`. The Coding Agent uses them, and a comment in `run.ts` describes them as the entry for other harnesses. `@duya/agent-coding`'s package exports do not publish those functions. `src/index.ts` exports `runCodingAgent`, registration, and the coding lifecycle. Importing the shell from inside the Coding Agent package would be a private dependency. This design keeps the coordinator on the public Harness SDK. Pulling the shell out into a shared package is a separate decision, recorded below, and is not required to build the example.

Agent packages must not import `@duya/client` or `@duya/client-sdk` (`scripts/check-agent-boundaries.mjs`). The kernel must not refer to the Coding Agent. The coordinator therefore owns its plan and its delegation policy. The kernel keeps the checkpoint, the ledger, the child identity, and the wait. The demo process that starts `duya-kerneld` sits under `scripts/`, the same kind of place as `kernel/scripts/run-p0-e2e.mjs`.

The CLI distribution registers one harness, `duya-coding`, and the TUI renders the Coding Agent's protocol. The first try path is a script, not a TUI session.

## Shape

Two harness templates, one package.

- `duya-coordinator` receives a project brief, stores the plan, spawns one child per open task, and waits for receipts.
- `duya-coordinator-worker` receives one task, performs that task's workspace write, then sends one receipt to its parent.
- `duya-coding` is selected per task when the brief says so. The coordinator does not import the coding loop. It spawns the registered template and sends the same kind of initial message Coding already uses for a delegated task: `kind: "user_msg"`, text content, and `delegation.task_id`.

The package follows `agents/coding`:

```text
agents/coordinator/
  duya-plugin.json          # the coordinator agent
  package.json              # @duya/agent-coordinator
  README.md                 # product-facing; written with the implementation
  src/                      # plan, coordinator loop, task worker, registration
scripts/run-coordinator-demo.mjs
```

`duya-plugin.json` describes the coordinator only. The manifest schema has one `agent` entry. The task worker is a second template exported by the package's registration module, the way `resolveCodingAgentHarness` exports the Coding Agent's command spec. The demo registers both templates. A later CLI registration can do the same without making the coordinator the default.

Suggested ids, open to renaming:

| | Value |
| --- | --- |
| Plugin id | `example:duya-coordinator` |
| Harness template | `duya-coordinator` |
| Worker template | `duya-coordinator-worker` |
| Protocol | `duya.coordinator/v1` |

`example:` keeps it distinct from `builtin:duya-coding`. The protocol is the coordinator's own. It does not reuse `duya.conversation/v1`, so the Coding TUI is not asked to render it.

A brief is one channel message:

```json
{
  "kind": "project.start",
  "project_id": "greeting",
  "goal": "Add a greeting and a note",
  "worker": "duya-coordinator-worker",
  "tasks": [
    { "id": "greeting", "title": "Write the greeting", "path": "src/greeting.txt", "body": "hello\n" },
    { "id": "note", "title": "Write the note", "path": "src/note.txt", "body": "shipped\n", "hold_after_write_ms": 15000 }
  ]
}
```

`hold_after_write_ms` exists for the demo, so a person can stop the worker after the file is on disk and before the receipt is sent. It is not a coordinator feature beyond that.

`worker: "duya-coding"` on a task means that task goes to the Coding Agent. The parent session must already hold the grants that child needs (`/models/*`, `/fs`, and `/process` when the task runs commands). The coordinator can only pass a subset of its own grants. The reproducible demo leaves this unset and uses the task worker.

## Durable plan

The checkpoint `control_state` is the plan the process needs after a restart:

- protocol, schema version, phase (`planning`, `delegating`, `waiting`, `done`)
- project id, goal, ordered tasks
- for each task: status (`pending`, `spawned`, `done`, `failed`), child actor id, spawn key, write key, receipt key
- the wait correlation id

State entries are the history a person can read back: plan accepted, task delegated, receipt recorded. Journal events mirror the same transitions for the demo script.

The project id comes from the brief. When the brief omits it, the coordinator uses the admitted message sequence. It does not generate a fresh id on each process start. A redelivered brief then matches the plan already in the checkpoint.

The user message is acknowledged in the same commit that stores the plan. A crash before that commit redelivers the brief. A crash after it does not open a second plan.

Two workspace files make the plan visible:

- `coordinator/plan.md` is written once, with idempotency key `plan-file:{project_id}`.
- `coordinator/status.md` is rewritten as tasks move, each revision under its own key. Those revisions are new records. They are not a second write of `src/greeting.txt` or `src/note.txt`.

## Delegation

Spawning uses `actors.spawn` with a stable key `spawn:{project_id}:{task_id}`. The same key and the same arguments return the existing child. The same key with different arguments is an error, so the coordinator stores the spawn arguments in the checkpoint before it calls spawn, and reuses them on resume.

The initial task message is part of that spawn. The kernel stores it under `init:{spawn key}` and does not deliver it twice.

Children do not inherit mounts, grants, or budgets. The coordinator passes them explicitly:

- Workspace mounts narrowed from the parent mount. A read-only parent stays read-only.
- The task worker gets `/fs` read and write, plus `send` on `/actors/{parent}` so it can return a receipt.
- The parent's spawn grant lists the templates it may start. The Coding Agent's own session grant lists only `duya-coding`. A coordinator session lists `duya-coordinator-worker` and, when coding workers are wanted, `duya-coding`.
- Supervision stays the kernel default used by Coding: `on_parent_terminate: cascade_kill`, `on_parent_cancel: propagate_cancel`, `on_child_failure: notify_parent`. `detach` is rejected by the kernel because children share the parent's budget.

After each spawn, the coordinator commits the child id, then waits with `actors.wait`. The barrier's correlation id is `wait:{project_id}` and stays fixed across restarts. The wait commits that checkpoint and parks. It becomes ready when every waited child has exited, or when that child has a receipt message stored under the task's correlation id. An idle child is not a result. On wake, the coordinator issues the same wait again.

The worker's receipt uses `actors.send` with key `task-result:{project_id}:{task_id}` and that task id as the correlation id. Channel admission deduplicates the key, so a restarted worker does not create a second receipt.

## Crash and resume

The kernel already does the process recovery. `ProcessSupervisor` calls `handle_crash` when the harness exits unexpectedly. The actor moves to `PARKED` with backoff `min(1000 * 2^(n-1), 60000)` ms. `consecutive_failures` clears on the first successful `commit` or `park` of the new epoch. After five failures the actor becomes `FAILED`. A parent crash does not kill children. Children are torn down on an explicit kill, a terminal commit, a final failure, or budget exhaustion.

What the coordinator adds is the policy on top of that restart.

| Already recorded | On the next start |
| --- | --- |
| Plan committed and message acked | Keep the plan. Acknowledge a redelivered brief only. |
| Spawn key already used | `actors.spawn` returns the same child. Do not send a second initial message. |
| `/fs` write `SETTLED` for `task-write:{project_id}:{task_id}` | `invoke` with that key returns the cached result. The driver does not run again. |
| Write left `UNKNOWN` | Do not call `invoke` until `resolve_effect` records a decision. |
| Receipt key already admitted | `actors.send` returns the existing message. |
| Wait parked | Issue `actors.wait` again with `wait:{project_id}`. |

A side-effecting `/fs` write that dies in `INTENT` becomes `UNKNOWN`. The kernel will not replay it. `invoke` of that key fails with `EFFECT_UNKNOWN` until the actor reconciles it. Reads are different: a non-side-effect intent becomes `INTERRUPTED_RETRYABLE` and may run again. `AWAITING_TRAP` is left as it is. This example's writes use `side_effect: true` and an allow grant, so the demo does not depend on an approval trap.

Reconciliation for a task file is evidence from the workspace, using the kernel's resolution values `confirmed_settled` and `confirmed_not_executed`:

1. On bootstrap, read `unresolved_effects` (Harness SDK `queryUnresolvedEffects`).
2. For a task write still `UNKNOWN`, `stat` and `read` the target path. Those are fast-path reads.
3. When the file bytes equal the task body, resolve `confirmed_settled` and keep the write result. Do not `invoke` again.
4. When the file is absent, resolve `confirmed_not_executed`, then `invoke` once with the same key.
5. When the file exists and the bytes differ, leave the task failed and surface that in `coordinator/status.md`. Do not overwrite it and do not guess.

`recoverEffect` in the Harness SDK requires an evidence object. The coordinator always sends one: the path, the observed etag or a note that the file is absent, and the comparison result.

Two details the implementation must not copy by accident:

- The Harness SDK types `resolution` as `"CONFIRMED" | "NOT_EXECUTED"`. The kernel enum serializes as `confirmed_settled`, `confirmed_not_executed`, and `abandoned`. The SDK forwards the string it is given.
- The Coding Agent's restart path passes `"NOT_EXECUTED"` for unresolved effects that are not already `SETTLED` or `FAILED`, with a fixed evidence reason, and does not read the file first. That is Coding's policy for its own tools. The coordinator's file tasks need the evidence check above so a write that did land is not issued again.

Confirming that the kernel accepts the snake_case values is part of implementation, not a kernel change. Aligning the SDK union with the kernel enum is a separate fix if we want it.

Keys are chosen before the call and stored in the checkpoint. They are derived from the project id and task id. They are not random per process, and they are not the message sequence of a later retry.

## Try path

Still build from source. No credentials for the default demo.

```sh
npm ci
npm run kernel:build
npm run -w @duya/agent-coordinator build
node scripts/run-coordinator-demo.mjs
```

The script starts a temporary `duya-kerneld` with its own data directory and workspace, registers `duya-coordinator` and `duya-coordinator-worker`, spawns the coordinator, sends the brief above, and runs the demo below. It prints the workspace path, the plan status, and the process ids it stops. It tears the temporary daemon down on the way out.

Someone who has already followed the [quickstart](quickstart.md) has Node, Rust, dependencies, and a kernel binary. They still build `@duya/agent-coordinator` once. `npm run build:cli` is the Coding Agent's path and is not required for this script. The script does not attach to a person's existing `DUYA_DATA_DIR`.

A Coding Agent worker is a second invocation of the same coordinator, with a task that names `duya-coding`, after the quickstart's model setup. That path spends provider quota. The documented crash demo does not.

## Demo narrative

The script is the reproducible version of this story. A person can also stop the printed process id themselves; the script does it so the result does not depend on timing luck beyond the hold window.

1. The coordinator writes `coordinator/plan.md` with both tasks open, then `src/greeting.txt`. The status shows the greeting task finished and the note task handed to a worker.
2. The note worker writes `src/note.txt` and updates the status to say the file is written and the receipt is not sent yet. It then holds.
3. The script records the note file's modification time and stops that worker process.
4. The kernel parks the worker and starts it again after the backoff. The worker finds the write already settled, or reconciles `UNKNOWN` because the bytes match, and does not write the file again. The modification time is unchanged. The body is still `shipped\n`, once.
5. The worker sends the receipt. The coordinator, which was waiting, marks the note task done. `coordinator/status.md` shows both tasks finished. `src/greeting.txt` was not written a second time either.

A second beat, in the same script if the first beat is stable: stop the coordinator while it is waiting on the note worker, before step 5. The plan file remains. When the kernel starts the coordinator again, its checkpoint still has the greeting task done and the note child's actor id. Spawn is not called for the greeting. The wait uses `wait:{project_id}` again. The note worker is still the same actor.

What the demo treats as success:

- Both output files exist with the brief's bytes, each once.
- The note file's modification time does not change across the worker's restart.
- The coordinator's checkpoint lists one child per task.
- The status file ends on both tasks finished.

What it does not show: a model plan, a TUI, or an OS-level sandbox around the harness.

## Decisions to discuss

1. **Public SDK versus extracting the coding shell.** This draft uses `@duya/harness-sdk` directly, because `runHarnessShell` is not a published export. Extracting it would let the coordinator share checkpoint, wait, and recovery boilerplate with Coding. That extraction touches the official agent and should be its own change if we want it.
2. **Default worker.** This draft's promoted demo uses the task worker so a stranger needs no API key. The Coding Agent is an optional worker. The other choice is to make the Coding Agent the only worker and accept that the crash demo needs a model.
3. **How it is launched.** This draft uses one script and does not register the harness in the CLI. Registering it beside `duya-coding` would make `duya session new` able to start it, and would also put a protocol the TUI does not render into the default host.
4. **Effect-resolution vocabulary.** The coordinator should send the kernel's `confirmed_settled` / `confirmed_not_executed` values. Whether to change the Harness SDK union, and whether Coding's `"NOT_EXECUTED"` path should be revisited, is separate from this example.
5. **Package id.** `example:duya-coordinator` versus `builtin:duya-coordinator`. The first keeps the example visibly distinct from the default Coding Agent.
6. **Failed evidence.** When a task file exists but its bytes differ, this draft stops that task and records the mismatch. Overwrite, and a manual resolve command, are both possible later policies.
