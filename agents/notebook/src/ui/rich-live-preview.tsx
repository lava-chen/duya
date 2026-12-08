import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { StateField, type EditorState, type Text } from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { GFM, parser } from "@lezer/markdown";
import { NotebookMarkdown } from "./notebook-markdown.js";
import styles from "./notebook.module.css";

type RichBlock = { from: number; to: number };
const markdown = parser.configure(GFM);
type MarkdownTree = ReturnType<typeof syntaxTree>;
const syntaxBlocks = new WeakMap<MarkdownTree, RichBlock[]>();
const fallbackTrees = new WeakMap<Text, MarkdownTree>();
const roots = new WeakMap<HTMLElement, Root>();

export function notebookRichBlocks(state: EditorState): RichBlock[] {
  if (state.doc.length > 300_000) return [];
  const doc = state.doc;
  let tree = syntaxTree(state);
  if (tree.type.name !== "Document") {
    // Standalone uses without the Markdown language still get the same output.
    let fallback = fallbackTrees.get(doc);
    if (!fallback) { fallback = markdown.parse(doc.toString()); fallbackTrees.set(doc, fallback); }
    tree = fallback;
  }
  const cached = syntaxBlocks.get(tree);
  if (cached) return cached;
  const blocks: RichBlock[] = [];
  for (let node = tree.topNode.firstChild; node; node = node.nextSibling) {
    if (!["FencedCode", "Table", "BulletList", "OrderedList"].includes(node.name)) continue;
    if (node.name === "FencedCode" && (node.lastChild?.name !== "CodeMark" || node.firstChild?.from === node.lastChild.from)) continue;
    // Do not replace a trailing structure whose parser view stopped mid-block.
    if ((node.to >= tree.length && tree.length < doc.length) || node.to - node.from > 32_000) continue;
    blocks.push({ from: doc.lineAt(node.from).from, to: doc.lineAt(node.to).to });
  }
  syntaxBlocks.set(tree, blocks);
  return blocks;
}

export function inactiveNotebookBlocks(state: EditorState): RichBlock[] {
  return notebookRichBlocks(state).filter(block =>
    !state.selection.ranges.some(range => range.from <= block.to && range.to >= block.from));
}

class MarkdownBlockWidget extends WidgetType {
  constructor(readonly source: string, readonly theme: "light" | "dark", readonly zh: boolean) { super(); }
  eq(other: MarkdownBlockWidget) {
    return this.source === other.source && this.theme === other.theme && this.zh === other.zh;
  }
  toDOM(view: EditorView) {
    const el = view.dom.ownerDocument.createElement("div");
    el.className = `${styles.reading} ${styles.liveBlock}`;
    el.dataset.notebookLiveBlock = "";
    el.tabIndex = 0;
    el.title = this.zh ? "点击编辑 Markdown 源文" : "Click to edit Markdown source";
    const edit = () => {
      // Position is live: a previous edit may have shifted this unchanged widget.
      const from = view.state.doc.lineAt(view.posAtDOM(el)).from;
      view.dispatch({ selection: { anchor: from }, effects: EditorView.scrollIntoView(from) });
      view.focus();
    };
    el.addEventListener("mousedown", event => {
      if (event.button !== 0 || (event.target as Element).closest("button, a, input")) return;
      event.preventDefault();
      edit();
    });
    el.addEventListener("keydown", event => {
      if (event.target !== el || (event.key !== "Enter" && event.key !== " ")) return;
      event.preventDefault();
      edit();
    });
    const root = createRoot(el);
    roots.set(el, root);
    root.render(<NotebookMarkdown source={this.source} theme={this.theme} zh={this.zh} />);
    return el;
  }
  destroy(el: HTMLElement) {
    const root = roots.get(el);
    roots.delete(el);
    if (root) queueMicrotask(() => root.unmount());
  }
}

export function richLivePreview(theme: "light" | "dark", zh: boolean) {
  const build = (state: EditorState) => Decoration.set(inactiveNotebookBlocks(state).map(({ from, to }) =>
    Decoration.replace({ block: true, widget: new MarkdownBlockWidget(state.doc.sliceString(from, to), theme, zh) }).range(from, to)), true);
  return StateField.define({
    create: build,
    update: (value, tr) => tr.docChanged || tr.selection || syntaxTree(tr.startState) !== syntaxTree(tr.state) ? build(tr.state) : value,
    provide: field => EditorView.decorations.from(field),
  });
}
