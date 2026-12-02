# `@duya/harness`

Duya's minimal agent harness runtime and atomic composable primitives. Official and third-party agents (such as `@duya/agent-coding`) consume only these public entrypoints with zero private runtime privileges.

## Unified Entrypoints

- **`@duya/harness`** (primary Node entrypoint): Runtime lifecycle (`runAgent`, `runHarnessShell`, `RuntimeHandle`, `ActorLifecycle`), atomic primitives (`invokeModel`, `executeTool`, `executeToolBatch`, `walkEntryChain`, `toSyscallSpawnRequest`), and core types.
- **`@duya/harness/protocol`** (browser-safe contract entrypoint): Minimal common control state (`CommonControlState`, `AgentManifest`) and standard traits (`duya.conversation/v1`, `duya.artifacts/v1`). Zero Node or SDK imports.
- **`@duya/harness/kits`** (optional higher-level extensions & starters): `loadInstructions`, `loadSkills`, `createMcpExtension`, turn helpers, and `createReAct` starter template.

Granular subpaths (`./runtime`, `./extensions`, `./traits/*`, `./kits/*`) remain available for backwards compatibility.

## Agent commands

An `AgentDefinition` or `HarnessExtension` can expose `commands`. Each command declares `name`, `description`, optional `aliases`, an optional `argument` hint and `required` flag, plus an async `execute(argument, rt)` handler. Names and aliases must be unique within the harness. Only descriptors cross the process boundary; handlers stay inside the harness.

```ts
commands: [{
  name: "status",
  description: "Inspect this agent",
  async execute(_argument, rt) {
    return `Phase: ${rt.state.phase}`;
  },
}]
```

`runAgent` publishes the current catalog as a `common.commands` state entry before resuming execution. Clients read this catalog from the active session and send `{ kind: "agent_command", command, argument }` with normal priority. The lifecycle shell dispatches these messages before `onMessage`, validates arguments, and requires an idle agent. Commands queued during a turn execute after it finishes; commands encountered while awaiting traps are rejected. Results and errors are persisted as `common.command_result`, and `common.command_completed` updates client activity state. Commands never become model input.

Catalogs replace previous versions, including an empty catalog when commands are removed. TUI/platform command names and aliases take precedence over agent commands. Direct `runHarnessShell` users can supply the same `commands` option; when omitted, the shell does not publish a catalog.
