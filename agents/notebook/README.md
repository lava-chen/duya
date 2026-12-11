# Notebook writing assistance

Notebook edits Markdown in CodeMirror. Folder vaults save ordinary Markdown files on disk. Writing preferences and legacy browser notes use renderer-local storage. Built-in writing rules do not use a model.

## Write in Markdown

- Open a folder as a vault and open a Markdown file. The file tree and tabs take you between notes without losing the caret, scroll position, or undo history of an open tab. Notebook automatically reopens the last vault when the existing vault session still authorizes that folder. The folder button shows recent vaults and an action to open a new folder. The separate restore-last-note setting controls whether the previous file or an empty tab opens. **New note** creates and opens an empty, uniquely named Markdown file in the last folder selected in the tree (or the vault root if no folder was selected). The tab-bar plus still opens an empty tab without creating a file.
- Right-click a note to rename it within its current folder, copy its absolute path, or move it to `.trash/notebook/` after confirmation. File operations use the open vault and reject unsaved changes; they never permanently delete a note.
- Live Preview keeps Markdown on disk, not in a proprietary block store. Click a rendered link to edit its source; Ctrl/Cmd-click follows it. Relative Markdown links stay inside the vault. The outline opens on hover or Enter, and Escape closes it.
- Notebook automatically saves Markdown edits after a short pause. Ctrl+S (Cmd+S on macOS) can flush the current note immediately. Edits made after a save starts remain unsaved until the next write. If the file changed outside Notebook, the original is not overwritten: you can copy the draft or save a new Markdown recovery copy. Closing a dirty tab requires a separate discard action.
- On an empty line, use the gutter **+** or type **/** to insert a heading, list, quote, code block, equation, or diagram. Use the arrow keys and Enter to choose, or Escape to keep typing.
- Select plain text for the floating formatting tools. Existing links and protected Markdown syntax are left alone. The command menu never sends content to a model.

## Writing assistance

Notebook enables AI by default. It uses the saved Notebook model or, when there is only one usable model, that model automatically. With several candidates and no saved choice, select one under **Settings → Plugins → Notebook → Notebook models**. That is also where you can switch off AI across vaults or set a separate full-review model. Model settings do not change Coding or send note content. If the saved route is no longer available, Notebook does not silently send text to a different provider.

Opening an existing note does not send its contents. The next completed sentence or paragraph can send that passage and limited surrounding context to the selected model. Explicit full review or a draft directive can send more, up to the full note. If no usable model is connected, offline editing and autosave still work.

## Behavior

- **While writing:** With AI enabled, Enter and a short pause after sentence-ending punctuation review the finished block with bounded nearby context. Input composition never triggers a mid-typing rewrite. AI offers a concrete replacement in the editor; **Apply** replaces the marked text and **Dismiss** leaves it unchanged. Applied edits use the regular undo history. No local correction is silently written.
- **Full review:** Choose **Review this note** to explicitly review up to 16,000 characters and 400 lines. Safe replacements appear on the original text, just like fast review. A standalone `//ai …` or `?? …` is an explicit request for a separate draft preview.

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
