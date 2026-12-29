import React, { useEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { StateField, type EditorState, type Text } from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { GFM, parser } from "@lezer/markdown";
import { aiEditField, isRangeInAiEdit } from "./ai-edit-widget.js";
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
    blocks.push({ from: doc.lineAt(node.from).from, to: doc.lineAt(Math.max(node.from, node.to - 1)).to });
  }
  syntaxBlocks.set(tree, blocks);
  return blocks;
}

export function inactiveNotebookBlocks(state: EditorState): RichBlock[] {
  return notebookRichBlocks(state).filter(block =>
    !state.selection.ranges.some(range => range.from <= block.to && range.to >= block.from) &&
    !isRangeInAiEdit(state, block.from, block.to));
}

function LiveMarkdownContent({
  source,
  theme,
  zh,
  resolveLink,
  container,
}: {
  source: string;
  theme: "light" | "dark";
  zh: boolean;
  resolveLink?: (href: string) => (() => void) | null;
  container: HTMLElement;
}) {
  const enabledRef = useRef(false);
  useEffect(() => {
    enabledRef.current = true;
    for (const box of container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
      box.disabled = false;
      box.setAttribute("aria-label", zh ? "切换待办状态" : "Toggle task");
    }
  }, [container, source, zh]);
  return <NotebookMarkdown source={source} theme={theme} zh={zh} resolveLink={resolveLink} />;
}

class MarkdownBlockWidget extends WidgetType {
  constructor(
    readonly source: string,
    readonly theme: "light" | "dark",
    readonly zh: boolean,
    readonly resolveLink?: (href: string) => (() => void) | null,
  ) { super(); }
  eq(other: MarkdownBlockWidget) {
    return this.source === other.source && this.theme === other.theme && this.zh === other.zh && this.resolveLink === other.resolveLink;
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
    const toggleCheckbox = (checkbox: HTMLInputElement) => {
      const boxes = Array.from(el.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
      const index = boxes.indexOf(checkbox);
      if (index < 0) return;
      const blockPos = view.posAtDOM(el);
      const block = inactiveNotebookBlocks(view.state).find(b => blockPos >= b.from && blockPos <= b.to);
      if (!block) return;
      const blockText = view.state.doc.sliceString(block.from, block.to);
      const matches = Array.from(blockText.matchAll(/^(\s*[-*+]\s+)(\[[ xX]\])(?=\s)/gm));
      const match = matches[index];
      if (!match || match.index === undefined) return;
      const markFrom = block.from + match.index + match[1].length;
      const nextMark = match[2].toLowerCase() === "[x]" ? "[ ]" : "[x]";
      view.dispatch({ changes: { from: markFrom, to: markFrom + 3, insert: nextMark } });
    };
    el.addEventListener("mousedown", event => {
      if (event.button !== 0) return;
      const target = event.target as Element;
      const checkbox = target.closest<HTMLInputElement>('input[type="checkbox"]');
      if (checkbox) {
        event.preventDefault();
        event.stopPropagation();
        toggleCheckbox(checkbox);
        return;
      }
      if (target.closest("button, a, input")) return;
      event.preventDefault();
      edit();
    });
    el.addEventListener("click", event => {
      const checkbox = (event.target as Element).closest('input[type="checkbox"]');
      if (checkbox) {
        event.preventDefault();
        event.stopPropagation();
      }
    });
    el.addEventListener("keydown", event => {
      if (event.target !== el || (event.key !== "Enter" && event.key !== " ")) return;
      event.preventDefault();
      edit();
    });
    const root = createRoot(el);
    roots.set(el, root);
    root.render(<LiveMarkdownContent source={this.source} theme={this.theme} zh={this.zh} resolveLink={this.resolveLink} container={el} />);
    return el;
  }
  destroy(el: HTMLElement) {
    const root = roots.get(el);
    roots.delete(el);
    if (root) queueMicrotask(() => root.unmount());
  }
}

export function richLivePreview(theme: "light" | "dark", zh: boolean, resolveLink?: (href: string) => (() => void) | null) {
  const build = (state: EditorState) => Decoration.set(inactiveNotebookBlocks(state).map(({ from, to }) =>
    Decoration.replace({ block: true, widget: new MarkdownBlockWidget(state.doc.sliceString(from, to), theme, zh, resolveLink) }).range(from, to)), true);
  return StateField.define({
    create: build,
    update: (value, tr) =>
      tr.docChanged ||
      tr.selection ||
      syntaxTree(tr.startState) !== syntaxTree(tr.state) ||
      tr.startState.field(aiEditField, false) !== tr.state.field(aiEditField, false)
        ? build(tr.state)
        : value,
    provide: field => EditorView.decorations.from(field),
  });
}
