# Notebook editor interaction

Notebook keeps the local Markdown file as the source of truth. Blocks are
ranges derived from the parsed document, not separately persisted objects.
The UI should feel like a block editor without converting the user's files.

## References and decisions

| Reference | What Notebook borrows | What Notebook does differently |
| --- | --- | --- |
| [Jotion tutorial](https://www.youtube.com/watch?v=0OaDyjB9Ib8) and [public recreation](https://github.com/sgbj/notion-clone/blob/main/components/editor.tsx) | A document-first editor with controls at the block rather than in the app header | Neither the cloud stack nor the JSON storage model |
| [BlockNote's add-button source](https://github.com/TypeCellOS/BlockNote/blob/main/packages/react/src/components/SideMenu/DefaultButtons/AddBlockButton.tsx) | An adjacent plus and handle, with one insertion palette for plus and slash | Opening via plus does not insert an empty block. Escape leaves the file unchanged. |
| [AFFiNE's drag and selection tests](https://github.com/toeverything/AFFiNE/blob/canary/tests/blocksuite/e2e/drag.spec.ts) | Block selection is distinct from a text-highlight gesture; dragging carries the block | Single-click selects one whole top-level Markdown block. Native selection supports copy and replace. No arbitrary nesting on drop. |
| [Lexical's draggable block playground](https://github.com/facebook/lexical/blob/main/packages/lexical-playground/src/plugins/DraggableBlockPlugin/index.tsx) | Separate insertion UI and drag target indicator; use the editor's document operations | A move is one undoable CodeMirror transaction, never a DOM reorder. |

## Interaction rules

- **Caret / text selection:** text editing and the small inline formatting bar.
- **Whole block:** hover a block to reveal plus and six dots. Clicking six dots
  selects its full Markdown source and paints a full-width tint. Clicking back
  in the text or pressing Escape leaves block selection. Nested lists, fenced
  code, tables, multiline paragraphs and display math are treated as units.
- **Insert:** plus or Ctrl/Cmd+Shift+Enter opens the palette after the current
  block or at an empty line. A typed slash filters the same allowed actions
  on a clean line. Arrow keys and Enter pick an option; Escape closes the menu.
  Escape leaves a deliberately typed slash in place.
- **Move:** drag the six dots and use the insertion line, or use Alt+Shift+Enter
  to select and Alt+Up/Down to reorder from the keyboard. A move that would
  absorb adjacent Markdown into the moved block is rejected unless a blank
  separator keeps the structure intact. Front matter is not a movable block.
- **Preview:** some rendered blocks show their Markdown source when selected,
  matching the current CodeMirror live-preview convention. Selecting or
  hovering does not write the file; confirmed changes use the existing autosave.
- **Safety:** no injected HTML, JSON migration, external drag payload, or nested
  cross-document moves. Controls leave IME composition and read-only mode alone.

## Ownership

- `editor-blocks.ts`: source ranges, structural boundaries and safe move planning.
- `block-gutter.ts`: hovered/selected/drag states and block gestures.
- `authoring-controls.ts`: the shared insertion catalogue, menu state and inline formatting.
- `authoring-controls.module.css`: editor-local appearance using Duya theme tokens.

Put new insertion types in the shared catalogue. Let future block actions reuse
the same ranges and transactions; don't create a parallel selection model or
another menu per input method.
