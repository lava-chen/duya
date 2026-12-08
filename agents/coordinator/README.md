# Project Coordinator

`duya-coordinator` is a long-lived project Agent. The model chooses its next action with native tool calls. A tracked task is a record, not an execution request. Creating an Agent does not create tasks; linking a task to one or more Agents does not send them work.

## Use it

- **Desktop:** select **Coordinator → Projects → +**, name the project and select a local workspace. Send a first message to start the conversation. The right panel separates Tasks, Agents, Project documents, approvals and Agent notifications. Open a Worker there to read its transcript or send it a follow-up without leaving the project. To allow non-default Worker models, select their configured profile IDs under **Allowed Worker models** when creating the project.
- **Terminal:** use the shared session switcher or `duya tui --harness duya-coordinator --cwd <workspace>`. The plugin contributes `/agents`, `/peek <actor_id>`, `/tell <actor_id> <message>`, `/documents` and `/doc <path>`. These are views/commands on the existing TUI, not a second shell.

The Coordinator can search, read and edit authorized repository files directly. Shell calls are subject to the project session's Kernel approvals. An isolated Worktree is opt-in for an Agent that needs to edit; read-only Agents cannot write or get Shell grants. Worktrees are never merged or discarded automatically.

## Verified runtime boundaries

| Layer | Implementation |
| --- | --- |
| Native Tool Calling | `src/engine/native-coordinator.ts` sends standard model tool schemas via the Kernel Model Provider and returns native tool-result blocks. No JSON Actions parser or DAG in the default path. Only explicit `send_message` and `ask_question` generate model-authored user replies. |
| Agent collaboration | `src/engine/native-tools.ts` uses Kernel-trusted plugin contract slots, narrow grants, parent-derived mounts and scoped channels. Worker mode reuses the same Actor; Subagent mode is one-shot. Results and authenticated Kernel exit notifications enter the inbox and wake a parked Coordinator. A Coding parent can also delegate through its Coordinator slot and receives one durable, correlated result. |
| Task and project state | Project-local tracker, Agent references and named Markdown documents live in the Coordinator checkpoint. Journal events project those records into UI and TUI. Old workspace Markdown is not rewritten by the native runtime. User Memory remains a separate, Actor-bound provider; dynamic tools are discovered on demand within granted namespaces. |
| Transcript and recovery | Full native transcript lives in Kernel entries. The active turn only sends a bounded, whole-turn window to the model; older messages are explicitly searchable. Inbox ack, pending native calls, tool cursor and project changes are committed through SDK checkpoints. Stable per-call keys bind side effects, worker spawn and dispatch; unsettled effects are not blindly retried with new keys. |
| Safety boundary | Kernel owns Actor scheduling, supervised children, channels, effect state, approvals and sandboxing. Coordinator consumes public Harness SDK and model schema; no private Coding imports, client package imports in the harness, Kernel database access or ABI changes. |

### Migration and compatibility

The same `duya.coordinator/v1` client protocol opens existing projects. The first native boot journals the legacy checkpoint as evidence and imports task records, child references, notes and decisions. Old in-flight tasks become blocked for review rather than restarting automatically. Legacy journal and existing workspace documents are retained. Old standalone workflow demos explicitly select `DUYA_COORDINATOR_POLICY=scripted` or `llm`; normal Desktop and TUI sessions never do so.

### Current limits

- Call `list_worker_models` before using `create_agent(model_profile: …)`. Only mounted and already-authorized profiles can be delegated. An explicit profile pins the Coding Worker for its lifetime; it receives just that profile’s `complete` grant with the parent rule’s policy, constraints and expiration. Follow-up messages cannot change it. Existing projects are not silently granted more profiles.
- Child Actors select an authorized plugin contract slot and scope **within** the parent environment. A read-only Worker may be narrowed to one project directory. A writable Worker still needs an approved independent worktree. `environment_id` may assert the current binding; it cannot select a different one. Open the project in a different environment as a separately authorized root if needed. See the [cross-environment boundary](../../docs/coordinator-cross-environment.md).
- Existing MCP and Memory grants can be consumed, not provisioned by this harness. The project store is local to one root Actor; no user-wide Memory writes or cross-project read access are implicit.
- No arbitrary workflow/marketplace tool import, hosted VM, GitHub integration, or automatic merge is introduced. Long-context trimming is bounded context assembly, not a new compaction or semantic-memory engine.

## Run the acceptance checks

```sh
npm run -w @duya/agent-coordinator build
npm test -- agents/coordinator/src
node scripts/coordinator/native-runtime-smoke.mjs
DUYA_CHROME=/path/to/chromium node scripts/coordinator/desktop-project-smoke.mjs
```

For an opt-in synthetic run against an already configured provider: `node scripts/coordinator/live-model-smoke.mjs default`. It uses a separate temporary Kernel and workspace, with no Shell or write authority. Append `--worker` to also verify native delegation and Worker result integration in the synthetic workspace.

The runtime fixture uses a real temporary Kernel and Coding Worker processes, with a deterministic model endpoint. It checks plain chat, mounted repo reads, independent tasks, parallel and reused Workers, wakeups, reverse Coding-to-Coordinator delegation, and recovery after a real daemon crash. The Chromium fixture checks the Desktop entry point through the same Kernel interfaces. These are runtime tests, not a claim about unconstrained model decision quality.
