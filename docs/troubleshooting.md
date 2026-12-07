# Troubleshooting

First identify which path failed: **client → Kernel → Harness → model or tool**. Do not reset the data directory or remove a socket to fix a model error.

## Check the CLI and Kernel

Run from the source checkout, in the same environment as the client you are diagnosing:

```sh
node --version
node apps/cli/dist/index.js --help
node apps/cli/dist/index.js kernel status
node apps/cli/dist/index.js agent list
```

The CLI uses a local Unix socket and may bootstrap a daemon when running product commands. These checks are not a remote-WebSocket probe. For an external connection, use the relevant client's **Settings → Kernel**.

| Symptom | What to check |
| --- | --- |
| CLI entry or Kernel binary is missing | Rebuild with `npm run build:cli` and `npm run kernel:build`. The CLI override is `DUYA_KERNELD_BIN`; Desktop uses `DUYA_KERNEL_BIN`. |
| Client reports an incompatible Kernel | Rebuild client and Kernel from the same source revision. Restart the intended daemon when active sessions and jobs can safely stop. A new binary on disk does not replace an already running daemon. |
| Desktop reports a running Kernel without a discoverable protected WebSocket | Check that the expected daemon was started by the current CLI and that Desktop and CLI use the same data root. Connect to its existing protected endpoint, or restart that daemon safely. Do not delete a live socket or start a second daemon against the same data directory. |
| Web loads but says Kernel disconnected | The static server alone is not enough. Verify the protected loopback address and token; see [Web setup](clients.md#web). `ws://` on loopback is separate from the HTTP address serving the UI. |
| Kernel connects but Coding will not open | Confirm that the connected host has the Coding Harness registered, not merely a running daemon. Check that the session is on the intended Kernel. |
| Coding opens but the model is unavailable | Verify the account and upstream model, then choose a usable profile via `/model` or Desktop settings. An authentication or provider error is not fixed by restarting the Kernel. |
| Ctrl+B does nothing, or Bash stays in the foreground | Check there is an active, detachable Coding Bash job in this session. Then verify matching current builds, local Linux/Bubblewrap, and a profile requiring the sandbox. The ordinary foreground route still works where the background feature is unavailable. |
| Job says `unknown` after restart | The Kernel cannot confirm the outcome. Inspect files or other effects before rerunning; neither success nor rollback can be assumed. |
| Parent is waiting but a child looks idle or blocked | Check the current task ID, child activity, and pending approvals. Idle alone is not a result. See [sub-agent waiting](coding-tasks.md#delegate-a-sub-agent). |
| MCP tool is missing after adding its server | Check whether the server is enabled, discoverable, and mounted. Then check the session grant. Installing an MCP server does not grant tool access. See [MCP configuration](mcp-cli.md). |
| Dev can`t reach an approved registry while the host uses Fake-IP DNS | Check the broker denial and configure an [explicit trusted upstream](execution-security.md#persisted-execution-configuration). Do not disable the sandbox to work around reserved IP rejection. |
| Auto won`t apply a reviewed patch | Check source HEAD, working-tree cleanliness, and whether the reviewed bytes changed. Export the patch if the original checkout has diverged; see [review and apply](execution-security.md#review-patch-and-apply). |
| Auto-Dreaming is enabled but nothing ran | Run `duya memory --project <id> auto status` and `auto check`. Check whether the workspace and model route are authorized, the idle/batch gate is met, and an existing candidate needs review. A closed CLI/TUI is not a background controller. |

## Report an issue

Include the client (Desktop, TUI, or Web), OS, checkout or release version, reproduction steps, expected and actual results, and the exact error text. For task issues, include whether the Kernel was restarted or only the client was closed. Share logs only after removing API keys, authentication tokens, sensitive paths, and unnecessary prompt or tool content.
