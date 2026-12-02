# `@duya/harness`

Duya's agent harness framework. Provides protocol contracts, composable traits, runtime orchestration, extension hooks, and reusable agent kits (ReAct loop, context pipelines, instructions/skills loaders, workspace tools).

Official and third-party agents (such as `@duya/agent-coding`) are built purely on top of these public exports without any private runtime privileges.

## Exports

- `@duya/harness`: Root framework surface (protocol, extensions, runtime).
- `@duya/harness/protocol`: Browser-safe minimal interaction contract (`AgentManifest`, `CommonControlState`).
- `@duya/harness/traits/*`: Browser-safe composable traits (`conversation`, `artifacts`).
- `@duya/harness/extensions`: Strategy, tool, and extension hook interfaces.
- `@duya/harness/runtime`: Actor runtime (`runAgent`, `runHarnessShell`, virtual FS, recovery, retry).
- `@duya/harness/kits/*`: Reusable strategies, context pipelines, loaders, and toolkits.
