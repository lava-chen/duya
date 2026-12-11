# Notebook writing assistance

Notebook edits Markdown in CodeMirror. Folder vaults save ordinary Markdown files on disk. Writing preferences and legacy browser notes use renderer-local storage. Built-in writing rules do not use a model.

## Write in Markdown

- Open a folder as a vault and open a Markdown file. The file tree and tabs take you between notes without losing the caret, scroll position, or undo history of an open tab. Notebook automatically reopens the last vault when the existing vault session still authorizes that folder. The folder button shows recent vaults and an action to open a new folder. The separate restore-last-note setting controls whether the previous file or an empty tab opens. **New note** creates and opens an empty, uniquely named Markdown file in the last folder selected in the tree (or the vault root if no folder was selected). The tab-bar plus still opens an empty tab without creating a file.
- Right-click a note to rename it within its current folder, copy its absolute path, or move it to `.trash/notebook/` after confirmation. File operations use the open vault and reject unsaved changes; they never permanently delete a note.
- Live Preview keeps Markdown on disk, not in a proprietary block store. Click a rendered link to edit its source; Ctrl/Cmd-click follows it. Relative Markdown links stay inside the vault. The outline opens on hover or Enter, and Escape closes it.
- Notebook automatically saves Markdown edits after a short pause. Ctrl+S (Cmd+S on macOS) can flush the current note immediately. Edits made after a save starts remain unsaved until the next write. If the file changed outside Notebook, the original is not overwritten: you can copy the draft or save a new Markdown recovery copy. Closing a dirty tab requires a separate discard action.
- On an empty line, use the gutter **+** or type **/** to insert a heading, list, quote, code block, equation, or diagram. Use the arrow keys and Enter to choose, or Escape to keep typing.
- Select plain text for the floating formatting tools. Existing links and protected Markdown syntax are left alone. The command menu never sends content to a model.

## Enable for a note

In the local Desktop workbench, open a note and click **AI** in the upper-right corner. Select an available model in the dialog and confirm the data-sharing notice. The same model serves both tracks unless you pick a separate full-review model under Advanced. Notebook activates the selected route without changing Coding. Notebook remembers the explicitly approved model routes and the global AI switch across vaults. Turning AI off revokes that approval everywhere in Notebook.

For a host that cannot create local sessions, use a provisioned Notebook actor:

1. Add an enabled, tool-capable model in **Settings → Models**. In **Settings → Plugins → Notebook → Notebook models**, choose a model for writing assistance, optionally select a different one for full review, and save. You can also pick models from a note. Saving the preference does not send note content or change an already enabled session; grant consent in the note before using AI. There is no automatic fallback to a different profile.
2. Connect Notebook to that Kernel. A host that permits local sessions can start a registered `duya-notebook` template. For an externally managed Kernel, start a session once from the source checkout:

   ```sh
   npm run -w @duya/agent-notebook build
   node scripts/notebook/start-session.mjs /path/to/kernel.sock
   ```

   This registers the template and starts an actor with `complete` grants for only those two model profiles. It does not send any note content. Reuse the session rather than running the command for every note.
3. In Notebook, click **Enable AI**, read the data-sharing notice, and explicitly opt in. The notice covers Markdown notes across all Notebook vaults until you turn AI off. Reopening a note or switching vaults does not itself send any content. A changed account or model route requires fresh approval. Enter after a paragraph, or pause briefly after sentence punctuation, to ask for a rewrite of the sentences changed since the last review. The fast model receives the current block and a small sample of nearby prose to match your voice; Guarded replacements apply directly and can be reverted from Recent corrections. Uncertain edits stay as suggestions. When AI is connected, Notebook avoids running local prose rewriting over the same paragraph. Whole-note review is separate, can send the full note, and can apply one guarded correction directly and leaves uncertain or advisory feedback in **Margin notes**. When assistance is off or a request fails, local editing and rules continue to work.

## Behavior

- **Tier 0:** Leaves the active Markdown paragraph untouched. Enter ends ordinary prose paragraphs and Shift+Enter adds a soft line break; list and code controls keep their normal semantics. After the caret leaves, deterministic, eligible corrections apply in place without moving the cursor. Only the changed span briefly highlights; reduced-motion mode shows a static underline. **Recent corrections** can revert individual changes after the glow fades, while the tab stays open. Edits you later touch are no longer eligible for automatic reversion.
- **Tier 1:** Reviews on a paragraph break or after a brief pause following sentence-ending punctuation, rather than on each keystroke. Each target block has an in-memory checkpoint from its last successful fast review; the model receives the changed span (including removed and inserted text), the target block, and bounded nearby context. Checkpoints are scoped to the current editor session and block line; moving blocks can cause an extra review. The fast model returns small edits with literal anchors. Model responses wait until the input method finishes composition, even when the correction targets a different paragraph. Completed blocks are queued in small bursts; there is at most one fast request per note at a time. The editor rechecks the block, protected syntax, terms, and cursor before applying; if you keep writing in a different block, an unchanged target can still accept eligible edits. Changes to the active block remain suggestions. Grammar, uncertain IME replacements, and stylistic changes stay in the suggestions panel instead of rewriting your prose. Explicitly accepted repeat IME corrections may inform local rules; reverting an automatic correction protects the original.
- **Tier 2:** Checks after 18 seconds of inactivity and enough edits (or an inline directive). It sends cache hints for the system prompt and stable leading text, and emits suggestions only. A standalone `//ai …` or `?? …` on its own line can request a previewed draft; use **Replace directive** to insert it as an undoable edit. The slow track currently reviews at most 16,000 characters and 400 lines per snapshot, and drafts are intentionally single-line plain text. The panel initially shows up to two ranked suggestions. After opting in, use **Review this note** in Margin Notes to deliberately check the current note instead of waiting for idle review. Dismissals and explicit helpful votes affect the local writing profile.

Notebook owns review scheduling, policy, validation, and the writing profile. It calls the shared Kernel Model Provider through the Harness SDK at `/models/<profile>`; the provider resolves the configured backend and credentials. Notebook does not manage credentials, issue provider HTTP calls, or depend on Coding. The editor checks the live version again before writing. The Kernel does not implement a Notebook-specific policy.

## Verification

```sh
npx vitest run agents/notebook
npm run -w @duya/agent-notebook build
node scripts/notebook/kernel-offline.mjs
# Requires an installed Playwright Chromium, or NOTEBOOK_CHROMIUM=/path/to/chromium
node agents/notebook/tests/eval/writing-browser.mjs
node agents/notebook/tests/eval/writing-perf.mjs
```

The browser walkthrough uses synthetic notes, the real Notebook editor/renderer, Chromium's IME composition API, and stub file/model ports. It does not send any content to a model provider. Set `NOTEBOOK_SCREENSHOTS` to save flow screenshots. The typing benchmark reports synchronous editor dispatch latency in a synthetic 36,000-character Markdown document; it is not an end-to-end keyboard or model latency measurement.

The offline eval uses the Desktop development bootstrap to start an isolated real Kernel and mount the regular shared Model Provider. It fakes only the upstream HTTP response and covers distinct fast/slow routes, cache hints, structured results, and provider loss without falling back to the default model. Build the Desktop workspace dependencies (`npm run -w @duya/desktop build:deps`) and `kernel/target/debug/duya-kerneld` first, or set `DUYA_KERNELD_BIN` to an existing Kernel executable. These tests do not measure real-provider precision, prefix cache hit rate, or P95 latency. Use a separately consented corpus and configured provider to measure those before enabling new categories of silent edits.
