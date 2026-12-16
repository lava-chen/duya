import { Prec, Transaction, type Text, type EditorState } from "@codemirror/state";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorView, keymap } from "@codemirror/view";
import { findMarkdownProtectedRanges } from "../engine/doc-state-mirror.js";
import { GFM, parser } from "@lezer/markdown";

export interface WritingBlock {
  readonly from: number;
  readonly to: number;
  readonly firstLine: number;
  readonly lastLine: number;
}

const markdown = parser.configure(GFM);
const blocks = new WeakMap<Text, readonly WritingBlock[]>();
const blocked = new Set(["FencedCode", "CodeBlock", "Table", "HTMLBlock", "LinkReference"]);
const isWritable = (name: string) => name === "Paragraph" || /^(?:ATX|Setext)Heading[1-6]$/.test(name);
const asBlock = (doc: Text, from: number, to: number): WritingBlock => {
  const first = doc.lineAt(from);
  const last = doc.lineAt(Math.max(from, to - 1));
  return { from: first.from, to: last.to, firstLine: first.number, lastLine: last.number };
};

/** A source paragraph (including hard-wrapped lines) is one editing block. */
export function writingBlockAt(doc: Text, pos: number, state?: EditorState): WritingBlock | undefined {
  if (pos < 0 || pos > doc.length || doc.length > 120_000) return;
  const liveTree = state && syntaxTree(state);
  if (state?.doc === doc && liveTree?.type.name === "Document") {
    const through = Math.min(doc.length, doc.lineAt(pos).to + 1);
    const tree = liveTree.length >= through ? liveTree : ensureSyntaxTree(state, through, 5);
    if (!tree) return;
    for (const side of [-1, 1]) {
      let candidate: WritingBlock | undefined;
      let excluded = false;
      for (let node = tree.resolveInner(pos, side); node; ) {
        if (blocked.has(node.name)) { excluded = true; break; }
        if (!candidate && isWritable(node.name)) candidate = asBlock(doc, node.from, node.to);
        if (!node.parent) break;
        node = node.parent;
      }
      if (!excluded && candidate && pos >= candidate.from && pos <= candidate.to) return candidate;
    }
    return;
  }
  let index = blocks.get(doc);
  if (!index) {
    const result: WritingBlock[] = [];
    markdown.parse(doc.toString()).iterate({
      enter(node) {
        if (blocked.has(node.name)) return false;
        if (!isWritable(node.name)) return;
        // Syntax inside a list/quote still keeps its original editable prefix.
        result.push(asBlock(doc, node.from, node.to));
        return false;
      },
    });
    index = result;
    blocks.set(doc, index);
  }
  let left = 0;
  let right = index.length - 1;
  while (left <= right) {
    const mid = (left + right) >>> 1;
    const block = index[mid];
    if (pos < block.from) right = mid - 1;
    else if (pos > block.to) left = mid + 1;
    else return block;
  }
}

export function isBlockSelected(state: EditorState, block: Pick<WritingBlock, "from" | "to">): boolean {
  return state.selection.ranges.some(range => range.from <= block.to && range.to >= block.from);
}

function insertParagraphBreak(view: EditorView, soft: boolean): boolean {
  const { state } = view;
  const { main, ranges } = state.selection;
  if (view.compositionStarted || state.readOnly || ranges.length !== 1 || !main.empty || state.doc.length > 120_000) return false;
  // Reuse CodeMirror's incremental syntax tree through the cursor before falling back to a full parse.
  const through = Math.min(state.doc.length, main.head + 1);
  const liveTree = syntaxTree(state);
  const tree = (liveTree.type.name === "Document" && (liveTree.length >= through ? liveTree : ensureSyntaxTree(state, through, 5)))
    || markdown.parse(state.doc.toString());
  let block = tree.resolveInner(main.head, -1);
  while (block.parent && block.parent.name !== "Document") block = block.parent;
  if (block.name !== "Paragraph") return false;
  const source = state.doc.toString();
  if ((source.includes("$") || source.includes("`") || source.includes("[") || source.includes("---")) &&
      findMarkdownProtectedRanges(source).some(range => range.from < main.head && main.head < range.to)) return false;
  view.dispatch({
    changes: { from: main.head, insert: soft ? "\n" : "\n\n" },
    selection: { anchor: main.head + (soft ? 1 : 2) },
    annotations: Transaction.userEvent.of(soft ? "input.type.soft-break" : "input.type.paragraph-break"),
    scrollIntoView: true,
  });
  return true;
}

export const notebookParagraphKeys = Prec.high(keymap.of([
  { key: "Enter", run: view => insertParagraphBreak(view, false) },
  { key: "Shift-Enter", run: view => insertParagraphBreak(view, true) },
]));
