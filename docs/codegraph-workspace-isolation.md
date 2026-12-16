# Use Codegraph with Dreaming on Linux

Keep the normal local Codegraph MCP entry (`codegraph serve --mcp`). In Coding, open
a local project and choose **Trust this folder** once. The trusted Host starts an
isolated Codegraph for that project on demand. There is no MCP configuration
edit or restart for each folder. Choosing **Continue without trust** still
allows chatting and using Dreaming, with Codegraph disabled for that project.
Use **Revoke folder trust** in the workspace menu to remove it later.

Linux needs the installed Codegraph npm bundle and bubblewrap. The tool reads
a bounded source snapshot; it receives no network, inherited user environment,
Host control socket, filesystem credentials, or Dreaming data directory. The
Host checks the Kernel actor's actual workspace at tool invocation, and a
protected session gets only an exact Codegraph query grant. The existing tool
approval policy still applies. Other, unisolated local MCP servers retain
their previous safety interlock.

Source snapshots skip hidden and generated files, symlinks, multiply linked
files, and oversized files. The disposable index is refreshed when the
workspace's MCP process is started again; this is not a live file watcher.
Multiple separately trusted folders may be used in the same Desktop session.

## Verify locally

```sh
DUYA_TEST_CODEGRAPH_BWRAP=1 npm test -- packages/client/src/host/isolated-codegraph.test.ts
npm run -w @duya/desktop build
DUYA_KERNEL_BIN=/path/to/duya-kerneld node apps/desktop/scripts/smoke-isolated-codegraph.mjs
```

The Desktop smoke verifies memory before and after trusting a folder, checks
that the normal MCP configuration is unchanged and tests the exact Codegraph
grant and cross-workspace isolation through a real Kernel.
