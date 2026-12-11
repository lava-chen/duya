import { isolateHistory } from "@codemirror/commands";
import { Prec, StateEffect, StateField, type Text } from "@codemirror/state";
import { Decoration, EditorView, GutterMarker, ViewPlugin, gutter, keymap, type BlockInfo } from "@codemirror/view";
import { blockAt, editorBlocks, reorderBlock } from "./editor-blocks.js";
import styles from "./authoring-controls.module.css";

const selectBlock = StateEffect.define<{ from: number; to: number } | null>();
const hoverBlock = StateEffect.define<number | null>();

export function notebookBlockControls(zh: boolean, options: {
  openMenu(view: EditorView, from: number): boolean;
  closeMenu: StateEffect<true>;
  opening(effect: StateEffect<unknown>): boolean;
  isProtected(doc: Text, from: number, to: number): boolean;
}) {
  const { openMenu, closeMenu, opening, isProtected } = options;
  const selectedBlock = StateField.define<{ from: number; to: number } | null>({
    create: () => null,
    update(previous, tr) {
      const effect = tr.effects.find(effect => effect.is(selectBlock));
      if (effect?.is(selectBlock)) return effect.value;
      return tr.docChanged || tr.selection || tr.effects.some(opening) ? null : previous;
    },
    provide: field => EditorView.decorations.compute([field], state => {
      const span = state.field(field);
      if (!span) return Decoration.none;
      const lines = [];
      for (let i = state.doc.lineAt(span.from).number; i <= state.doc.lineAt(span.to).number; i++) {
        lines.push(Decoration.line({ class: styles.blockSelected }).range(state.doc.line(i).from));
      }
      return Decoration.set(lines);
    }),
  });
  const hovered = StateField.define<number | null>({
    create: () => null,
    update(previous, tr) {
      const effect = tr.effects.find(effect => effect.is(hoverBlock));
      return effect?.is(hoverBlock) ? effect.value : tr.docChanged ? null : previous;
    },
  });

  function moveBlock(view: EditorView, from: number, slot: number, follow = true) {
    if (view.state.readOnly || view.compositionStarted) return false;
    const move = reorderBlock(view.state.doc, from, slot);
    if (!move) return false;
    view.dispatch({ changes: move.changes, selection: { anchor: move.from, head: move.to },
      effects: [selectBlock.of(move), closeMenu], annotations: isolateHistory.of("full"), userEvent: "move.block", scrollIntoView: follow });
    view.focus();
    return true;
  }

  const blockControls = ViewPlugin.fromClass(class {
    drag: { from: number; doc: Text } | null = null;
    indicator: HTMLElement;
    constructor(readonly view: EditorView) {
      this.indicator = view.dom.ownerDocument.createElement("div");
      this.indicator.className = styles.dropLine;
      this.indicator.hidden = true;
      this.indicator.setAttribute("aria-hidden", "true");
      view.dom.append(this.indicator);
    }
    reset() { this.drag = null; this.indicator.hidden = true; }
    update(update: { docChanged: boolean }) { if (update.docChanged) this.reset(); }
    destroy() { this.indicator.remove(); }
    target(event: DragEvent) {
      if (!this.drag || this.drag.doc !== this.view.state.doc) return;
      const view = this.view;
      const { blocks, start } = editorBlocks(view.state.doc);
      const y = event.clientY - view.documentTop;
      const line = view.lineBlockAtHeight(y);
      if (line.from < start || !blocks.length) return;
      const span = blockAt(view.state.doc, line.from);
      let slot: number, top: number;
      if (span) {
        const first = view.lineBlockAt(span.from);
        const last = view.lineBlockAt(span.to);
        const before = y < (first.top + last.bottom) / 2;
        slot = blocks.indexOf(span) + (before ? 0 : 1);
        top = (before ? first.top : last.bottom) + view.documentTop;
      } else {
        const next = blocks.findIndex(candidate => candidate.from > line.from);
        slot = next < 0 ? blocks.length : next;
        top = line.top + view.documentTop;
      }
      const sourceIndex = blocks.findIndex(candidate => candidate.from === this.drag?.from);
      if (slot === sourceIndex || slot === sourceIndex + 1) return;
      return { slot, top };
    }
  }, { eventHandlers: {
    mousemove(event, view) {
      if (this.drag) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const button = target.closest<HTMLElement>("[data-notebook-block]");
      let from: number | undefined;
      if (button) from = Number(button.dataset.notebookBlock);
      else if (view.contentDOM.contains(target) || target.closest(".cm-gutters")) {
        const line = view.lineBlockAtHeight(event.clientY - view.documentTop);
        from = blockAt(view.state.doc, line.from)?.from;
        if (from === undefined && line.from === line.to) from = line.from;
      }
      const next = from ?? null;
      if (view.state.field(hovered) !== next) view.dispatch({ effects: hoverBlock.of(next) });
    },
    mouseleave(_event, view) {
      if (!this.drag && view.state.field(hovered) !== null) view.dispatch({ effects: hoverBlock.of(null) });
    },
    dragover(event, view) {
      if (!this.drag) return false;
      event.preventDefault();
      const target = this.target(event);
      this.indicator.hidden = !target;
      if (event.dataTransfer) event.dataTransfer.dropEffect = target ? "move" : "none";
      if (target) {
        const rect = view.contentDOM.getBoundingClientRect();
        Object.assign(this.indicator.style, { left: rect.left + "px", width: rect.width + "px", top: target.top + "px" });
      }
      return true;
    },
    dragleave(event, view) {
      if (this.drag && (!event.relatedTarget || !view.dom.contains(event.relatedTarget as Node))) this.indicator.hidden = true;
    },
    drop(event, view) {
      if (!this.drag) return false;
      event.preventDefault();
      const target = this.target(event), from = this.drag.from;
      this.reset();
      if (target) moveBlock(view, from, target.slot, false);
      return true;
    },
    dragend() { this.reset(); },
  } });

  function selectWholeBlock(view: EditorView, from: number) {
    const span = blockAt(view.state.doc, from);
    if (view.state.readOnly || view.compositionStarted || !span) return false;
    view.dispatch({ selection: { anchor: span.from, head: span.to }, effects: [selectBlock.of(span), closeMenu] });
    view.focus();
    return true;
  }

  class BlockControls extends GutterMarker {
    constructor(readonly from: number, readonly kind: "block" | "empty" | "incomplete", readonly active: boolean, readonly hover = false) { super(); }
    eq(other: BlockControls) {
      return this.from === other.from && this.kind === other.kind && this.active === other.active && this.hover === other.hover;
    }
    toDOM(view: EditorView) {
      const doc = view.dom.ownerDocument;
      const group = doc.createElement("div");
      group.className = styles.blockControls;
      group.dataset.notebookBlock = String(this.from);
      group.dataset.current = String(this.active);
      group.dataset.hovered = String(this.hover);
      const button = (label: string, symbol: string) => {
        const el = doc.createElement("button");
        el.type = "button";
        el.tabIndex = -1; // CodeMirror gutters are hidden from accessibility APIs; use the editor shortcuts.
        el.title = label;
        el.setAttribute("aria-label", label);
        el.textContent = symbol;
        group.append(el);
        return el;
      };
      if (this.kind !== "incomplete") {
        const add = button(zh ? "插入区块" : "Insert block", "+");
        add.onmousedown = event => event.preventDefault();
        add.onclick = () => openMenu(view, this.from);
      }
      if (this.kind !== "empty") {
        const grip = button(zh ? "选中区块（拖动排序）" : "Select block (drag to reorder)", "");
        grip.className = styles.grip;
        grip.draggable = this.kind === "block";
        grip.onclick = () => selectWholeBlock(view, this.from);        grip.ondragstart = event => {
          const span = blockAt(view.state.doc, this.from);
          const plugin = view.plugin(blockControls);
          if (view.state.readOnly || view.compositionStarted || !span || span.incomplete ||
              span.from !== this.from || !plugin || !event.dataTransfer) return event.preventDefault();
          // Never export notebook text through the browser drag clipboard.
          event.dataTransfer.setData("application/x-duya-notebook-block", "block");
          event.dataTransfer.effectAllowed = "move";
          plugin.drag = { from: span.from, doc: view.state.doc };
        };
        grip.ondragend = () => view.plugin(blockControls)?.reset();
      }
      return group;
    }
  }

  function marker(view: EditorView, line: BlockInfo) {
    const { doc, selection, readOnly } = view.state;
    if (readOnly || line.from < editorBlocks(doc).start) return null;
    const span = blockAt(doc, line.from);
    const head = view.state.field(selectedBlock)?.from ?? selection.main.head;
    const hover = view.state.field(hovered) === line.from;
    if (span?.from === line.from) return new BlockControls(span.from, span.incomplete ? "incomplete" : "block",
      head >= span.from && head <= span.to, hover);
    if (!span && line.from === line.to && doc.lineAt(line.from).length === 0 && !isProtected(doc, line.from, line.from + 1))
      return new BlockControls(line.from, "empty", head === line.from, hover);
    return null;
  }

  function moveSelected(view: EditorView, by: -1 | 1) {
    const selected = view.state.field(selectedBlock);
    if (!selected) return false;
    const { blocks } = editorBlocks(view.state.doc);
    const index = blocks.findIndex(span => span.from === selected.from);
    return moveBlock(view, selected.from, by < 0 ? index - 1 : index + 2);
  }

  return { selectedBlock, extension: [
    selectedBlock, hovered, Prec.highest(blockControls),
    EditorView.editorAttributes.from(selectedBlock, range => range ? { class: styles.selecting } : {}),
    gutter({
      class: styles.addGutter,
      lineMarker: marker,
      widgetMarker: (view, _widget, block) => marker(view, block),
      lineMarkerChange: update => update.docChanged || update.selectionSet ||
        update.startState.field(selectedBlock) !== update.state.field(selectedBlock) ||
        update.startState.field(hovered) !== update.state.field(hovered),
    }),
    Prec.highest(keymap.of([
      { key: "Alt-Shift-Enter", run: view => selectWholeBlock(view, view.state.selection.main.head) },
      { key: "Alt-ArrowUp", run: view => moveSelected(view, -1) },
      { key: "Alt-ArrowDown", run: view => moveSelected(view, 1) },
      { key: "Escape", run(view) {
        if (view.compositionStarted || !view.state.field(selectedBlock)) return false;
        view.dispatch({ selection: { anchor: view.state.selection.main.from }, effects: selectBlock.of(null) });
        return true;
      } },
    ])),
  ] };
}
