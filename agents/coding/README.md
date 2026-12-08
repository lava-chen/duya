# `@duya/agent-coding`

Duya's official local-first coding agent, built on the protocol and transport primitives in `@duya-ai/harness-sdk`.

## Entrypoints

- `@duya/agent-coding`: Run with `runCodingAgent(options)`, or assemble a complete definition with `createCodingAgentDefinition(ctx, options)`.
- `@duya/agent-coding/registration`: Resolve the executable and Kernel registration spec (`resolveCodingAgentBin`, `resolveCodingAgentHarness`).
- `@duya/agent-coding/presentation`: Session projection, command catalog, input encoding, and turn completion.
- `@duya/agent-coding/permissions`: Build the Kernel grants for a new Coding Agent session.
- `@duya/agent-coding/duya-plugin.json`: The Agent install manifest, with its process entry, protocol, and model and resource requirements.
- `@duya/agent-coding/tui-extension`: Terminal renderers and interactions for hosts that provide `@duya/tui`.
- `duya-agent-coding` CLI binary: Launches the coding agent harness process for `duya-kerneld`.

## Code structure

`src/engine/index.ts` assembles extensions and starts the agent. The execution path is:

```text
runCodingAgent
  → Coding runtime (connect + bootstrap)
  → createCodingAgentDefinition (instructions + Skills + MCP)
  → createCodingActor (defaults + tools + coding loop)
```

`src/engine/loop/actor.ts` owns the lifecycle and default configuration. Its scheduler manages pending tool calls. The Coding engine owns context projection, compaction, and tool execution. `src/registration.ts` derives the Kernel process registration from `duya-plugin.json`.

`src/protocol.ts` defines the browser-safe protocol, including the `edit` and `bash` contracts. The CLI loads the Agent's TUI renderer separately when starting the terminal interface and supplies the optional TUI SDK peer dependency.

For a custom lifecycle, call `createCodingActor(options)` directly; it accepts custom tools and prompt configuration. The former `createCodingAgent` wrapper is now a deprecated compatibility alias of `createCodingActor`. Existing root exports, including registration helpers and context/tool primitives, remain available.

## Desktop attachments

Files in a draft and sent message are shown above the text, in attachment order. Images use small previews, PDF files have a first-page preview and paging controls, and text, Markdown, and CSV open in file previews.

PDF files are limited to 1 MiB, 60 pages, and 64 KiB of extracted UTF-8 text. The original is saved for local preview; only locally extracted text is sent to the active model. There is no OCR. PDFs without extractable text are not sent; attach page images instead. Markdown previews do not fetch images or open embedded links.

```sh
npm run kernel:build
npm run -w @duya/desktop build:deps
DUYA_CHROME=/path/to/chromium node scripts/coding/document-attachments-smoke.mjs
```

## Turn step limit

Coding does not impose a model-call count limit by default. The Kernel's configured quotas and the Agent's context budget and cancellation behavior still apply. Set `maxSteps` to a positive safe integer in the Coding harness configuration or in `createCodingActor(options)` to cap committed model calls per turn. The counter survives approval waits and actor restarts. When the limit is reached, admitted tools settle before the Agent stops; send a new message to continue from the saved results.

## Session permissions

| Mode | Workspace files | Shell and configured MCP tools |
| --- | --- | --- |
| `ask` (default) | Allow reads and writes on mounted paths | Require approval |
| `auto-approve` | Allow reads and writes on mounted paths | Allow without approval |

Choose a mode with `duya tui --permissions ask` or `duya tui --permissions auto-approve`. The flag also applies to `duya run` and `duya session new`. The Kernel enforces the session's mounts and process sandbox configuration in both modes. Existing sessions keep their grants. `--yolo` selects `auto-approve`.

When a run needs approval, text output provides the session ID and JSON output emits an `approval_required` event. Open the session in the TUI to review the request.

For new sessions, use `--profile workspace|read_only|strict|host` and repeat `--root <directory>` to add workspace roots. In the TUI, use `/root <directory>` before opening the `/new` profile menu. The status bar shows the session profile and the last reported process backend. Host profile runs commands with your OS user permissions. The approval policy still applies.

In the TUI, open `/permission` and choose `ask` or `auto-approve`. The command is available before the first prompt. The client updates the current session's shell and MCP grants in one Kernel transaction, and subsequent calls use the new policy. A command that is already running continues under its original decision. Pending approval requests can still be approved or denied in the TUI.

## Background Bash

`bash` normally waits for the command and returns its output. With `background: true`, the same sandbox and approval rules apply, but the tool returns a Kernel job ID, status, and a starting log cursor instead of waiting for completion. Background jobs require a local sandbox.

Use `bash_status({ job_id, cursor?, wait_ms? })` to read status and a page of output. Pass `next_seq` as the next cursor. A wait of up to two seconds only observes the job. If `log_gap` is true, older output is no longer available; `earliest_seq` marks the beginning of the retained range. `bash_stop({ job_id })` requests cancellation of just that job. IDs do not grant access across sessions.

Live output is bounded. Completed output is kept for the most recent 32 jobs under the Kernel data directory, with a 64 KiB / 256-chunk cap per job. Reconnecting a client does not launch the command again. After a Kernel crash, an interrupted job can become `unknown`: the command is not replayed and live output that had not been saved may be unavailable.

## Slash commands

The Coding Agent declares `/compact` in its Harness definition. Clients discover it through the live session catalog and send a structured command; its handler summarizes the active coding context and records the new compaction anchor. It runs after the current turn finishes and reports an error while awaiting tool approval. An empty conversation returns a notice without calling the model.

`/effort` selects the session's reasoning effort: `default`, `low`, `medium`, `high`, or `xhigh`. The choice is stored in the Agent checkpoint and sent with subsequent model requests; `/effort default` restores the model default. Provider adapters translate the request for supported models and reject unsupported combinations. OpenAI reasoning models, DeepSeek (high), Claude thinking models, and selected Gemini models on Vertex are supported; Bedrock and other compatible providers currently reject explicit effort settings.

Additional commands can be supplied through `extraExtensions[].commands`, with the same public Harness interface. Terminal navigation, theme, provider login, model catalog browsing, and session/trap controls remain client or platform operations.

## Harness integration

The Coding runtime builds prompts and context, projects the conversation DAG, compacts history, schedules tool calls, and handles recovery policy. The Harness SDK provides the Kernel connection, effect evidence, trap barriers, and filesystem transport.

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

  subgraph harness["@duya-ai/harness-sdk · Kernel primitives"]
    lifecycle["Bootstrap · inbox · park"]
    primitives["Effect evidence · trap barriers · FS"]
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

### Custom isolation and worktrees

Pass `--sandbox-config <file.json>` when creating a session. The JSON can set `network` (`allow` or `deny`), `network_hosts` (exact DNS names), `env`, `caches`, `read_roots`, `write_roots`, and `deny_read`. Relative read and write roots are resolved from the configuration file's directory. Additional denies are combined with the built-in sensitive-file patterns.

With `network_hosts`, Kernel `/net` calls require both a matching domain and a capability grant. Shell commands remain network-isolated, including package managers. A process proxy is tracked separately. The `host` profile requires unrestricted networking.

```shell
duya workspace worktree ../proposal HEAD --cwd /path/to/repo
duya tui --cwd /path/to/proposal --profile workspace
```

The worktree command checks out a detached commit. Use Git's normal worktree commands to list or remove it.

For an SSH host or a running container, pass `--environment <target.json>` with an absolute target `--cwd` when creating a CLI/TUI session. Install the matching `duya-kerneld` executable on the target first. See the [remote environment setup](../../kernel/docs/rfc-0002-harness-isolation.md#ssh-与容器-environment).

### Harness icon

The Coding plug-in registers its own `assets/icon.png` under
`contributes.ui.icon` in `duya-plugin.json`. Desktop and Web show this icon next to
the active Harness name and in the switcher. Installed UI plug-ins can declare a
plug-in-relative PNG (up to 256 × 256 and 32 KiB). An omitted or unusable icon
falls back to the generic plug-in glyph.

### MCP tool discovery

Coding sends the same MCP model-tool definitions throughout a worker's conversation.
Use `tool_search({})` to list authorized namespaces, then
`tool_search({ namespace: "github-work", query: "pull request" })` to get matching
tools and their input schemas. Call a match through
`call_capability({ tool_ref, arguments })`. The reference is an opaque, short-lived
identifier; if it expires, the worker restarts, or the connection changes, search
again. Searching does not grant access or start a tool execution. The Kernel still
authorizes each invocation and requests approval when required. The MCP host checks
the bound tool version again before sending the arguments to the provider.

This path works without native model tool search. Fixed model-tool definitions
avoid a prefix change at discovery time; actual prompt cache reuse depends on the
model endpoint, history, and cache state.
