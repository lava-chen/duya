# Managing MCP servers from Duya CLI

Use the product CLI to manage user-level MCP configuration. Duya reads
`mcp.json` under `DUYA_DATA_DIR` (default `~/.duya`).

```sh
duya mcp add docs --url https://docs.example.com/mcp
duya mcp add local-docs -- /path/to/docs-mcp --stdio
duya mcp list
duya mcp test docs
duya mcp disable docs
duya mcp enable docs
duya mcp remove docs
```

Standalone configuration edits take effect at the next local Host start.
`test` connects and discovers tools, without mounting them or invoking any
tool. Stdio tests still start the specified executable. Commands are written as
an executable and separate argv entries, not evaluated by a shell. For plain
HTTP loopback, explicitly use `--allow-loopback`. Do not put credentials in a
URL or arguments; use the provider's authentication mechanism instead.

In an interactive Coding TUI session, ask Coding to add a server. Review the
URL or executable and arguments, then enter `INSTALL` or `SKIP`. Duya saves to
the same user-level configuration. It refreshes the MCP supervisor if the
terminal owns it and distinguishes a saved record from a mounted server.
It does not change any session's grants. Currently this is not an
OAuth login wizard or a session-private installation.

If the CLI reports another configuration update in progress, the lock already
exists. Permission or read-only-filesystem failures are reported as filesystem
errors instead; waiting for a lock will not resolve those failures.
