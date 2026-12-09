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

## Conversation branches

In the desktop or web Coding workbench, **More actions → Fork conversation** branches at the current settled checkpoint. In the message toolbar, **Fork from here** branches at the selected completed reply (or the completed reply to the selected user message). For plain user messages with a pre-turn checkpoint, **Rewind** starts a new branch before the message without sending anything, and **Edit** sends the revised text only in that new branch. Historical or inherited messages without an eligible checkpoint still support copying, but cannot branch at an inferred point. **Pin** keeps a local bookmark for an assistant reply in the current conversation; it does not add model context.

A fork uses the same workspace. It does not undo file changes, replay prior tool calls, or copy private actor attachments. The CLI and TUI also support checkpoint forks through `duya session fork` and `/fork`, respectively.

## Read-only Code Mode

In standard Coding sessions, `code_mode` runs an async JavaScript body in a
QuickJS-WASM Worker. Use an explicit JSON `return`. The only guest tool
references are `builtin:read`, `builtin:glob`, and `builtin:grep`; the live
registry and original schemas still apply. Plan mode, writes, shell, MCP and
nested Code Mode are unavailable. If a subcall needs approval, the run stops
and clears its pending approval; request that tool normally instead.

For example, one model tool invocation can find files and aggregate part of
their contents without adding each result to the model conversation:

```js
const { matches } = await tools.call("builtin:glob", { pattern: "src/**/*.ts", maxResults: 8 });
const pages = await Promise.all(matches.map(path =>
  tools.call("builtin:read", { path, startLine: 1, endLine: 5 })));
return { files: pages.length, bytes: pages.reduce((sum, page) => sum + page.bytesRead, 0) };
```

Defaults: 60 seconds, 64 MiB QuickJS heap, 100 calls, 8 concurrent calls, and
32 KiB each for the script and JSON result. Hosts can set `enableCodeMode: false`
or pass `codeModeLimits` within V1's hard caps. Only the outer result is sent
to the model. The Actor records bounded child-call metadata, not raw files.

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

Use `read` for a text excerpt: choose a 1-based inclusive line range, a
0-based byte offset at a UTF-8 boundary, or a saved `nextCursor` for the same
path. The Kernel returns bounded pages with the actual range and EOF status;
after a file changes, start a fresh read instead of joining pages from two
versions. Long lines can continue through the cursor without needing shell
access. Binary pages return metadata, not Base64. Line totals are only
reported when known, and direct seeks into very large files are bounded.

Use `view_image` to inspect a local screenshot, diagram, or photo with a
vision-capable model. Supply an absolute mounted path; normal Kernel file
permissions and approvals apply. PNG, JPEG and still WebP are supported up to
512 KiB and 16 megapixels (8192 pixels per side); make a smaller copy if needed.
Image bytes are recorded as a bounded tool observation and sent to the active
model only for recent observations in the current turn. They are not pasted as
Base64 into text or exported as a tool-output log.

Pass the exact `version` from Read to `edit` (also Coordinator's `edit_file`).
The Kernel reads the full matching UTF-8 version, then guards the write against
concurrent changes and keeps the file's ordinary permission bits. Supply exact,
unique `oldText` and explicit `newText` (empty only for deletion), or an
`edits` array of up to 16 non-overlapping changes against the same original.
No partial batch writes occur. Failure clues are bounded; the tool never
writes a fuzzy match. Native approvals retain the planned version and bytes.
This path requires support for versioned edit snapshots and regular UTF-8
files up to 1 MiB; it does not edit through symlinks or use the shell.

Write creates a new UTF-8 file by default. It never silently replaces an
existing file. To intentionally rewrite the whole file, use `mode: "replace"`
and the exact `version` returned by Read; if the file changes before the write
or during approval, the replacement is rejected. An empty file requires
explicit `data: ""`. Coding and Coordinator share this behavior and a 1 MiB
text limit. Use Edit for local changes; for mechanical bulk changes, preview a
formatter or script's scope and verify the diff. Do not treat Shell as a
fallback for version conflicts, permission denials, or the Edit size limit.

Shell commands run through Kernel's authorized `/bin/sh`. `timeoutMs`
limits execution; `waitMs` (1,500 ms by default) only limits how long a
managed local job occupies the turn. Short commands return their exit result.
Running jobs return the original job ID: inspect retained output with
`bash_status` and its cursor, or request cancellation with `bash_stop`.
Use `bash_wait` only when the active turn should park and continue after
that specific job finishes; otherwise completion is an Inbox notice.
Call `bash_wait({ job_id })` only if the current turn depends on that job.
The Harness parks and continues once after the same owned job completes;
without an explicit wait, completion stays in the Inbox.
For environments without managed jobs the command still waits synchronously.

Long output keeps bounded previews of both stdout and stderr, including
their tails. The automatic model previews also share a per-turn budget.
Neither Coding nor Coordinator writes a full shell log into the workspace.
Kernel retains a rolling buffer per managed job (64 KiB / 256 chunks,
whichever is reached first), keeping at most 32 completed buffers for up
to 24 hours. A missing cursor range or unfinished pipe drain is explicit.
The short result already committed to conversation history is separate
from the rolling log. A Kernel restart does not replay interrupted jobs.
If the outcome of a synchronous shell invocation is unknown after an
interruption, inspect side effects before considering a retry; Coding
does not mark the command as unexecuted by assumption.


## Background Bash

`bash` normally waits for the command and returns its output. With `background: true`, the same sandbox and approval rules apply, but the tool returns a Kernel job ID, status, and a starting log cursor instead of waiting for completion. Background jobs require a local sandbox.

Use `bash_status({ job_id, cursor?, wait_ms? })` to read status and a page of output. Pass `next_seq` as the next cursor. A wait of up to two seconds only observes the job. If `log_gap` is true, older output is no longer available; `earliest_seq` marks the beginning of the retained range. `bash_stop({ job_id })` requests cancellation of just that job. IDs do not grant access across sessions.

Live output is bounded. Completed output is kept for the most recent 32 jobs under the Kernel data directory, with a 64 KiB / 256-chunk cap per job. Reconnecting a client does not launch the command again. After a Kernel crash, an interrupted job can become `unknown`: the command is not replayed and live output that had not been saved may be unavailable.

## Slash commands

[Durable Model Context](docs/durable-model-context.md) describes request persistence, recovery and Actor Tree diagnostics.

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

Grep and Coordinator's `search_files` share a read-only workspace search. Give
a narrow path when possible. Hits include line numbers and compact excerpts;
use Read for exact surrounding lines. `partial: true` means the scan or result
was incomplete, not that unmatched text is absent. Directory searches skip
common dependency/build directories and special filesystem entries; the tool
does not interpret `.gitignore`. It requires a Kernel or worker that supports
text-page reads and does not need a shell or an installed `rg`.

Glob uses the same paginated directory walk as Grep, without opening files.
A bare pattern such as `package.json` matches names at any level; a pattern
with a slash such as `src/**/*.ts` is anchored to the search root. `*` and `?`
stay within one component; a whole `**` component can span zero or more
directories. A partial result includes a reason. The walk does not snapshot the entire workspace. Versioned directory pages stop
on mutation rather than mixing old and new pages; older providers are marked
partial when their directory results span multiple unversioned pages.

Use Glob with `mode: "fuzzy"` to find a file by an approximate name or path.
It ranks only the files visited within the scan budget and preserves partial
status; it is not a content search. Use Grep with `mode: "files"` for one hit
per file (paths only). It stops reading a file after finding a match, so it
does not classify that file's unread suffix. The default line mode still
returns line numbers and excerpts for verification.

Grep (including Coordinator's `search_files`) accepts an optional `glob`
before files are opened. For example, search with `path: "/workspace"` and
`glob: "agents/coding/src/**/*.ts"` to limit a text query to that source tree.
The same pattern syntax applies as in Glob. Results describe that scope, not
the whole project. Run `npm run eval:grep-filter` for a deterministic real
Kernel comparison on a read-only snapshot of Duya project files.


### Questions while the agent works

`ask_user` takes `waitMode: "wait"` (default) when the answer is required
before the current turn can proceed, or `waitMode: "background"` when
independent work can continue. Background questions get a pending receipt,
not an answer; replies arrive as a separate user input at a safe model
boundary, or wake an idle session. There is one outstanding background
question request per session. Use its desktop card, or `/answer <reply>`
in the TUI (`/answer --dismiss` to dismiss). Regular composer input still
goes to the conversation. Permission approvals keep their existing behavior.
