# `@duya/agent-coding`

Duya's official local-first coding agent, implemented exclusively on top of the public `@duya/harness` framework SDK without any private runtime access.

## Entrypoints

- `@duya/agent-coding`: Agent builder (`createCodingAgent`, `createCodingAgentDefinition`, `runCodingAgent`) and host harness registration helper (`resolveCodingAgentHarness`).
- `@duya/agent-coding/protocol`: Browser-safe interaction protocol (`CODING_PROTOCOL_ID`, `CODING_TRAITS`, state/entry types).
- `@duya/agent-coding/agent.json`: Standard `AgentManifest` descriptor.
- `duya-agent-coding` CLI binary: Launches the coding agent harness process for `duya-kerneld`.
