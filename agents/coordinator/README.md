# Project Coordinator

`duya-coordinator` is a long-lived project Agent. The model chooses its next action with native tool calls. A tracked task is a record, not an execution request. Creating an Agent does not create tasks; linking a task to one or more Agents does not send them work.

## Use it

- **Desktop:** select **Coordinator → Projects → +**, name the project and select a local workspace. Send a first message to start the conversation. The right panel separates Tasks, Agents, Project documents, approvals and Agent notifications. Open a Worker there to read its transcript or send it a follow-up without leaving the project. Use **Project model** beside Send to choose a saved, mounted model profile for the main conversation. The choice survives reopening and does not edit the shared default or Worker settings. Switch between turns. To allow non-default Worker models, choose those profile IDs separately under **Allowed Worker models** when creating the project.
- **Terminal:** use the shared session switcher or `duya tui --harness duya-coordinator --cwd <workspace>`. The plugin contributes `/agents`, `/peek <actor_id>`, `/tell <actor_id> <message>`, `/documents` and `/doc <path>`. These are views/commands on the existing TUI, not a second shell.

For temporary limits on **future Worker assignments**, send `/constraint set project release 2h Read only until CI clears.` in the project chat. Repeat the same scope and key to replace it, use `/constraint list` to see current entries or `/constraint remove project release` to remove one. A folder such as `/workspace/docs` scopes the rule to assignments that can operate there. Durations use `m`, `h` or `d` (maximum seven days). Only explicit user commands write this project-local ledger; it survives restarts. These are instructions, not Kernel permissions, and do not retroactively alter a running Worker or change its grants.

The Coordinator can search, read and edit authorized repository files directly. Shell calls are subject to the project session's Kernel approvals. An isolated Worktree is opt-in for an Agent that needs to edit; read-only Agents cannot write or get Shell grants. Worktrees are never merged or discarded automatically.

## Runtime boundaries

| Layer | Implementation |
| --- | --- |
| Native Tool Calling | `src/engine/native-coordinator.ts` calls the public `runCodingAgent` factory with a Coordinator prompt, project tools and input/reply policy. The factory owns the model/tool loop; there is no separate Coordinator scheduler or JSON Actions parser. Only `send_message` publishes an assistant chat bubble; `ask_question` creates a separate interactive card. |
| Agent collaboration | `src/engine/native-tools.ts` uses Kernel-trusted plugin contract slots, narrow grants, parent-derived mounts and scoped channels. Worker mode reuses the same Actor; Subagent mode is one-shot. Results and authenticated Kernel exit notifications enter the inbox and wake a parked Coordinator. A Coding parent can also delegate through its Coordinator slot and receives one durable, correlated result. |
| Task and project state | Project-local tracker, Agent references and named Markdown documents live under the Coordinator namespace of the shared durable checkpoint. Journal events project those records into UI and TUI. Old workspace Markdown is not rewritten by the native runtime. User Memory remains a separate, Actor-bound provider; dynamic tools are discovered on demand within granted namespaces. |
| Transcript and recovery | Transcript and tool results live in Kernel entries. Context budgeting and compaction reuse the Coding engine. The project transcript tool searches the conversation view. Checkpoints commit inbox acknowledgments and project changes; committed per-tool results are reused after restart. Stable per-call keys bind side effects, worker spawn and dispatch; unsettled effects are not blindly retried with new keys. |
| Safety boundary | Kernel owns Actor scheduling, supervised children, channels, effect state, approvals and sandboxing. Coordinator depends on the public Coding Agent package, Harness SDK and model schema. It does not depend on private Coding modules or a client package, read the Kernel database, or change the Kernel ABI. |

### Start a new project

The new runtime keeps the existing client protocol. Start a new Coordinator project instead of reopening an experimental checkpoint from the previous runtime. No migration runs automatically and no old project files are deleted. The legacy `DUYA_COORDINATOR_POLICY` execution modes have been removed.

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
