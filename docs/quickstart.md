# Quickstart

Build the current Duya source, start the Coding Agent in the TUI, and verify a model reply. This is a source workflow, not an upgrade from an older installer. The example uses a Unix-like shell; Linux with Bubblewrap is the supported path for the sandboxed background-task exercise.

**You need:** Node.js 22 or later, npm, stable Rust with Cargo, and a supported model account or API key. You can build the project and inspect CLI help without credentials. Sending a prompt to a remote provider uses that provider's quota.

## 1. Build from the repository root

In a fresh checkout:

```sh
npm ci
npm run kernel:build
npm run build:cli
node apps/cli/dist/index.js --help
```

The final command prints the CLI commands without starting a Kernel. On a working checkout with installed dependencies, rebuild the CLI and Kernel after changing revisions; you do not need to reinstall dependencies unless they changed.

## 2. Open a session and choose a model

Run from the project root, passing a directory you are comfortable letting Coding inspect:

```sh
npm run dev:tui -- --profile workspace --cwd /path/to/workspace
```

In the TUI, use `/login` to configure a provider and `/model` to choose a ready model. If supplying an API key via your shell, load it securely before starting Duya. The local CLI host supports `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`, as well as `DUYA_MODEL_API_KEY` with `DUYA_MODEL_PROTOCOL` and `DUYA_MODEL_NAME` if you need to select a specific adapter and upstream model. An existing registered model profile can take precedence. Never include a key in your chat prompt or check it into the repository.

Send this first prompt:

> Reply with the words “Duya is ready.” Do not read files or run commands.

**Success:** a reply appears in the active session. This checks the client, Kernel, Harness, and model path without granting additional capabilities. A connected Kernel alone does not prove the model is configured.

## 3. Reopen the same session

To view sessions from another shell, using the same `DUYA_DATA_DIR` if set:

```sh
node apps/cli/dist/index.js session list
npm run dev:tui -- --actor <actor-id>
```

Replace `<actor-id>` with the ID from the session list. For a GUI, follow the [client guide](clients.md). To try real work without changing files, see [Background tasks and sub-agents](coding-tasks.md). If a step fails, use [Troubleshooting](troubleshooting.md).
