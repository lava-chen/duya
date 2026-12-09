# Composer commands and references

Type `@` to choose a file, project skill, or mounted MCP server in an existing
Coding session. Choose the item rather than typing its label. Typed `@text` is
ordinary text, including if its label happens to match a real target. File and
skill candidates are scoped to the conversation that supplied them. Changing
sessions does not reuse those bindings. Pasting a structured selection carries
the original scope, so the receiving Harness may decline it.

On Desktop/Web, selected bindings are removable chips; partial token edits
remove the binding. Structured copy, cut, paste, undo and redo retain or remove
the matching metadata. Browser and terminal drafts stay separate per session
while the client is open. Submitted references are part of the durable
conversation entry and travel on both normal messages and steers.

Use `/` for a command, not an Agent instruction. The picker reads existing
Harness command descriptors and trusted UI extension registrations. Built-in
Harness/shell names retain priority over client plugin collisions; a plugin can
publish a namespaced command such as `/vendor:review`. Running a registered client
command does not send its text as a model message.

## Framework boundaries

- `@duya/plugin/session` defines mention ranges, stable target IDs, draft edit operations,
  discovery sources and the protocol-specific composer contribution.
- `@duya/ui` owns the accessible picker, keyboard navigation and
  cancellable candidate discovery. It cannot execute tools.
- A trusted browser workbench extension may register a mention source; the TUI
  resolves a trusted composer contribution by the active session protocol.
  Neither shell assumes a particular Agent for structured encoding.
- Coding validates references when admitting an input and revalidates them when
  building current-turn context. Files contribute a path, not file bytes. A
  selected available skill supplies bounded guidance. An MCP reference suggests
  `tool_search` and `call_capability` without calling either or changing grants.
- The MCP submenu reports mounted/configured status (not OAuth login or session
  authorization) and links to the existing Host Plugin Hub. OAuth and credential
  management belong to Host, not the composer. No Kernel ABI changes are needed.

References for the interaction model: [Codex composer history](https://github.com/openai/codex/blob/main/codex-rs/tui/src/bottom_pane/chat_composer_history.rs),
[Grok Build prompt editor](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/src/app/agent_view/prompt.rs)
and [Grok Build plugin commands](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/08-skills.md).

## Verify

```sh
npm run -w @duya/plugin build
npm run -w @duya/tui build
npm run -w @duya/agent-coding build
npm test -- packages/plugin agents/coding/src apps/cli/src/tui/shells/session
DUYA_CHROME=/usr/bin/google-chrome node scripts/coding/mentions/fedora.e2e.mjs
```

The last command creates an isolated temporary Kernel and workspace, runs
Chromium, and uses local fixture model and MCP responses.

### Plan

In a new Desktop or Web Coding session, select **Plan** beside the composer
and send your task. The first message and Plan activation are committed
together, before any model call. In an existing session use `/plan`.

Plan exposes `read`, `grep`, `glob`, `ask_user`, and `submit_plan` subject to
session grants. The Coding tool dispatcher refuses other model tool calls
before execution. This does not change the Actor's Kernel grants or add an
operating-system sandbox.

When the model submits a draft, review it above the composer. **Refine plan**
returns focus to the composer; sending feedback starts a new draft revision.
**Start implementation** approves only the displayed revision and starts one
normal turn. An outdated card cannot end Plan mode or start the model.

In the TUI, use `/plan status` to see the current draft's approval command.
`/plan approve <revision>` approves that draft; send a message to start work.
`/plan off` exits without approving. Mode and approval survive parking.

### Goal (experimental)

In a Coding session, `/goal <objective>` authorizes up to three automatic
turns, each with a ceiling of eight model calls (or the lower session limit).
`/goal status`, `/goal pause`, `/goal resume`, and `/goal clear` manage the
checkpointed objective. Goal uses the existing grants and approvals, not a
different runtime or permission profile.

Queued client input takes precedence at admission. A new ordinary user turn,
a cancelled/failed Goal turn, a text-only result, or the turn limit prevents
automatic continuation. A model reporting success stops for user review; the
report is not a proof that the objective was achieved. Goal cannot run in Plan.
