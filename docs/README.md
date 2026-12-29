# Duya documentation

These docs describe the current source checkout. Use the [release history](release-history.md) to identify older installers; the previous TypeScript Host releases do not behave like the Kernel-native workbench described here.

| I want to… | Start here |
| --- | --- |
| Run Duya and get a first reply | [Quickstart](quickstart.md) |
| Choose a client, reopen a session, or configure a model | [Desktop, TUI, and Web](clients.md) |
| Run a long shell command or delegate a read-only review | [Background tasks and sub-agents](coding-tasks.md) |
| Connect or manage an MCP server | [MCP configuration](mcp-cli.md) |
| Browse, install, or develop plug-ins | [Plug-in Marketplace](plugin-marketplace.md) |
| Edit Markdown and opt into AI writing help | [Notebook guide](../agents/notebook/README.md) |
| Resolve a connection, model, permission, or task issue | [Troubleshooting](troubleshooting.md) |
| Build an Agent or integrate a custom client | [Developer guide](developing.md) |
| Check API stability tiers, protocol compatibility, or OS sandbox support | [Compatibility & support policy](compatibility.md) |
| Choose an execution profile or review an isolated patch | [Execution security](execution-security.md) |
| Connect or manage a local inference service | [Local model services](local-model-services.md) |
| Bind a worker or reviewer from another Harness | [Harness contracts](harness-contracts.md) |
| Import, review, or consume project memory | [Dreaming and project memory](project-memory.md) |
| Implement a semantic memory consumer or provider | [Semantic memory contract](memory-contract.md) |

[December 8 source update](master-changes-2026-12-08.md)

## Architecture and reference

- [Repository architecture](architecture.md): package boundaries and product entry points.
- [Coding responsiveness and Kernel/Host benchmarks](agent-performance.md)
- [Kernel specification](../kernel/docs/spec.md): normative protocol and lifecycle; [environment and isolation](../kernel/docs/rfc-0002-harness-isolation.md): execution and trust boundaries.
- [Coding Agent reliability](coding-agent-reliability.md): model context, turn budgets, and recovery guarantees.
- [Attachments and context inputs](coding-context-inputs.md), [GUI workbench](ui-workbench.md), and [terminal rendering](cli-tui.md): implementation notes.
- [Background jobs design](background-jobs-design.md): design history. For current user controls and limits, use the [task guide](coding-tasks.md).

- [CLI installer and preview channel](cli-installer.md)

- [Plug-in marketplace](plugin-marketplace.md): catalog, package format, desktop and TUI installation.
