# `@duya/agent-coding`

Duya's official local-first coding agent, implemented exclusively on top of the public `@duya/harness` framework SDK without any private runtime access.

## Entrypoints

- `@duya/agent-coding`: Run with `runCodingAgent(options)`, or assemble a complete definition with `createCodingAgentDefinition(ctx, options)`.
- `@duya/agent-coding/registration`: Resolve the executable and Kernel registration spec (`resolveCodingAgentBin`, `resolveCodingAgentHarness`).
- `@duya/agent-coding/protocol`: Browser-safe interaction protocol (`CODING_PROTOCOL_ID`, `CODING_TRAITS`, state/entry types).
- `@duya/agent-coding/agent.json`: Standard `AgentManifest` descriptor.
- `duya-agent-coding` CLI binary: Launches the coding agent harness process for `duya-kerneld`.

## Code structure

`index.ts` assembles extensions and starts the agent. The execution path is:

```text
runCodingAgent
  → Harness runAgent (connect + bootstrap)
  → createCodingAgentDefinition (instructions + Skills + MCP)
  → createCodingActor (defaults + tools + coding loop)
```

`loop/actor.ts` owns the lifecycle and default configuration; `loop/scheduler.ts` manages pending tool calls. `context/` builds KV-cache-friendly prompts, projects history, and runs the Epoch layered snapshot pipeline (L0.5 admission truncation + artifact offload, L1 observation masking, and L2 incremental structured snapshots with verbatim tail preservation). `tools/` implements coding tools. `registration.ts` supplies the process-launch spec used by a Host.

For a custom lifecycle, call `createCodingActor(options)` directly; it accepts custom tools and prompt configuration. The former `createCodingAgent` wrapper is now a deprecated compatibility alias of `createCodingActor`. Existing root exports, including registration helpers and context/tool primitives, remain available.

## Slash commands

The Coding Agent declares `/compact` in its Harness definition. Clients discover it through the live session catalog and send a structured command; its handler summarizes the active coding context and records the new compaction anchor. It runs after the current turn finishes and reports an error while awaiting tool approval. An empty conversation returns a notice without calling the model.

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
