# `@duya/agent-coding`

Duya's official local-first coding agent, implemented exclusively on top of the public `@duya/harness` framework SDK without any private runtime access.

## Entrypoints

- `@duya/agent-coding`: Run with `runCodingAgent(options)`, or assemble a complete definition with `createCodingAgentDefinition(ctx, options)`.
- `@duya/agent-coding/registration`: Resolve the executable and Kernel registration spec (`resolveCodingAgentBin`, `resolveCodingAgentHarness`).
- `@duya/agent-coding/protocol`: Browser-safe interaction protocol (`CODING_PROTOCOL_ID`, `CODING_TRAITS`, state/entry types).
- `@duya/agent-coding/permissions`: Build the Kernel grants for a new Coding Agent session.
- `@duya/agent-coding/agent.json`: The Agent install manifest, with its process entry, protocol, and model and resource requirements.
- `@duya/agent-coding/tui-extension`: Terminal renderers and interactions for hosts that provide `@duya/tui-sdk`.
- `duya-agent-coding` CLI binary: Launches the coding agent harness process for `duya-kerneld`.

## Code structure

`src/harness/index.ts` assembles extensions and starts the agent. The execution path is:

```text
runCodingAgent
  → Harness runAgent (connect + bootstrap)
  → createCodingAgentDefinition (instructions + Skills + MCP)
  → createCodingActor (defaults + tools + coding loop)
```

`src/harness/loop/actor.ts` owns the lifecycle and default configuration. Its scheduler manages pending tool calls. The Harness owns context projection, compaction, and tool execution. `src/registration.ts` derives the Kernel process registration from `agent.json`.

`src/protocol.ts` defines the browser-safe protocol, including the `edit` and `bash` contracts. The CLI loads the Agent's TUI renderer separately when starting the terminal interface and supplies the optional TUI SDK peer dependency.

For a custom lifecycle, call `createCodingActor(options)` directly; it accepts custom tools and prompt configuration. The former `createCodingAgent` wrapper is now a deprecated compatibility alias of `createCodingActor`. Existing root exports, including registration helpers and context/tool primitives, remain available.

## Session permissions

| Mode | Workspace files | Shell and configured MCP tools |
| --- | --- | --- |
| `ask` (default) | Allow reads and writes on mounted paths | Require approval |
| `auto-approve` | Allow reads and writes on mounted paths | Allow without approval |

Choose a mode with `duya tui --permissions ask` or `duya tui --permissions auto-approve`. The flag also applies to `duya run` and `duya session new`. The Kernel enforces the session's mounts and process sandbox configuration in both modes. Existing sessions keep their grants. `--yolo` selects `auto-approve`.

When a run needs approval, text output provides the session ID and JSON output emits an `approval_required` event. Open the session in the TUI to review the request.

For new sessions, use `--profile workspace|read_only|strict|host` and repeat `--root <directory>` to add workspace roots. In the TUI, use `/root <directory>` before opening the `/new` profile menu. The status bar shows the session profile and the last reported process backend. Host profile runs commands with your OS user permissions. The approval policy still applies.

In the TUI, open `/permission` and choose `ask` or `auto-approve`. The command is available before the first prompt. The client updates the current session's shell and MCP grants in one Kernel transaction, and subsequent calls use the new policy. A command that is already running continues under its original decision. Pending approval requests can still be approved or denied in the TUI.

## Slash commands

The Coding Agent declares `/compact` in its Harness definition. Clients discover it through the live session catalog and send a structured command; its handler summarizes the active coding context and records the new compaction anchor. It runs after the current turn finishes and reports an error while awaiting tool approval. An empty conversation returns a notice without calling the model.

`/effort` selects the session's reasoning effort: `default`, `low`, `medium`, `high`, or `xhigh`. The choice is stored in the Agent checkpoint and sent with subsequent model requests; `/effort default` restores the model default. Provider adapters translate the request for supported models and reject unsupported combinations. OpenAI reasoning models, DeepSeek (high), Claude thinking models, and selected Gemini models on Vertex are supported; Bedrock and other compatible providers currently reject explicit effort settings.

Additional commands can be supplied through `extraExtensions[].commands`, with the same public Harness interface. Terminal navigation, theme, provider login, model catalog browsing, and session/trap controls remain client or platform operations.

## Harness integration

The Coding Agent uses the public `@duya/harness` API for Kernel connection and lifecycle (`runAgent` / `runHarnessShell`), runtime context, extensions, model invocation, and tool-batch execution. It keeps control of coding behavior: its own actor loop builds prompts and context, projects the conversation DAG, decides when to compact, schedules tool calls, and handles trap barriers and recovery. It does not use the generic `createReAct` starter.

Instructions and Skills are loaded from the virtual filesystem; optional MCP tools are discovered from Kernel-granted resources. Built-in coding tools (`read`, `write`, `edit`, `grep`, `glob`, `bash`) operate through the `/fs` and `/process` capabilities. Kernel owns durable actor state, checkpoints, effect tracking, and approval traps.

```mermaid
flowchart TB
  subgraph coding["@duya/agent-coding · user-space agent"]
    entry["CLI entry / Kernel harness registration"]
    setup["runAgent setup"]
    load["Load instructions + Skills<br/>Discover granted MCP tools"]
    actor["Coding actor lifecycle"]
    context["Coding loop<br/>DAG projection · prompt · compaction"]
    invoke["Harness invokeModel<br/>/models/{profile}"]
    scheduler["Coding scheduler<br/>Harness executeToolBatch"]
    tools["Coding tools<br/>read · write · edit · grep · glob · bash"]
    results["Persist assistant + tool results"]
    entry --> setup --> load --> actor --> context --> invoke
    invoke -->|"tool calls"| scheduler --> tools --> results --> context
    invoke -->|"final response"| results
  end

  subgraph harness["@duya/harness · shared runtime"]
    lifecycle["Bootstrap · resume · inbox · park"]
    primitives["Model + tool primitives<br/>effect recovery · extension hooks"]
  end

  subgraph kernel["duya-kerneld · durable execution + capabilities"]
    actor_runtime["Actor lease · checkpoint · state-entry DAG"]
    gateway["Capability resource gateway"]
    model["/models provider"]
    fs["/fs driver"]
    process["/process driver"]
    mcp["Granted /ext/* MCP resources"]
    traps["Effect ledger · approval traps"]
    actor_runtime --> gateway
    gateway --> model
    gateway --> fs
    gateway --> process
    gateway --> mcp
    gateway --> traps
  end

  setup --> lifecycle
  lifecycle --> actor_runtime
  actor -->|"lifecycle callbacks"| lifecycle
  context --> primitives
  invoke --> model
  scheduler --> primitives
  tools --> fs
  tools --> process
  load --> fs
  load --> mcp
  traps -. "approve / deny, then resume" .-> lifecycle
  results --> actor_runtime
```
