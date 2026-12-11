import { markdownLanguage } from "@codemirror/lang-markdown";
import { Text } from "@codemirror/state";
import { findMarkdownProtectedRanges, markdownFrontMatterLength, type TextSpan } from "../engine/doc-state-mirror.js";

type Block = TextSpan & { readonly incomplete?: boolean };
const cache = new WeakMap<Text, { start: number; blocks: readonly Block[] }>();

export function editorBlocks(doc: Text) {
  const cached = cache.get(doc);
  if (cached) return cached;
  if (doc.length > 120_000) return { start: doc.length + 1, blocks: [] };
  const source = doc.toString();
  const front = markdownFrontMatterLength(source);
  const start = front ? Math.min(doc.length + 1, doc.lineAt(front).to + 1) : 0;
  const candidates: Block[] = [];
  function add(from: number, to: number, incomplete = false) {
    candidates.push({ from: doc.lineAt(from).from, to: doc.lineAt(Math.max(from, to - 1)).to, incomplete });
  }
  const tree = markdownLanguage.parser.parse(source.slice(start));
  for (let node = tree.topNode.firstChild; node; node = node.nextSibling) {
    const incomplete = node.name === "FencedCode" &&
      (node.lastChild?.name !== "CodeMark" || node.firstChild?.from === node.lastChild.from);
    add(start + node.from, start + node.to, incomplete);
  }
  if (source.includes("$$")) {
    for (const span of findMarkdownProtectedRanges(source, { includePlainLiterals: false })) {
      if (span.from < start || !source.startsWith("$$", span.from) ||
          source.slice(doc.lineAt(span.from).from, span.from).trim()) continue;
      add(span.from, span.to, span.to - span.from < 4 || !source.slice(span.to - 2, span.to).endsWith("$$"));
    }
  }
  // Display math can contain blank lines and Markdown-looking syntax. One
  // control must cover the entire span, even when Lezer sees several nodes.
  const blocks: Block[] = [];
  for (const block of candidates.sort((a, b) => a.from - b.from || a.to - b.to)) {
    const prior = blocks.at(-1);
    if (prior && block.from <= prior.to) {
      blocks[blocks.length - 1] = { from: prior.from, to: Math.max(prior.to, block.to), incomplete: prior.incomplete || block.incomplete };
    } else blocks.push(block);
  }
  const result = { start, blocks };
  cache.set(doc, result);
  return result;
}

export function blockAt(doc: Text, pos: number): Block | undefined {
  const { blocks } = editorBlocks(doc);
  let lo = 0, hi = blocks.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (blocks[mid].to < pos) lo = mid + 1;
    else hi = mid;
  }
  const block = blocks[lo];
  return block && block.from <= pos ? block : undefined;
}

/** Reorder complete source spans, retaining the separator at each position. */
export function reorderBlock(doc: Text, from: number, slot: number) {
  const { blocks } = editorBlocks(doc);
  const index = blocks.findIndex(block => block.from === from);
  if (index < 0 || slot < 0 || slot > blocks.length || slot === index || slot === index + 1) return;
  const target = slot > index ? slot - 1 : slot;
  const first = Math.min(index, target), last = Math.max(index, target);
  const spans = blocks.slice(first, last + 1);
  if (spans.some(span => span.incomplete)) return;
  const entries = spans.map(span => doc.sliceString(span.from, span.to));
  const [moved] = entries.splice(index - first, 1);
  entries.splice(target - first, 0, moved);
  const a = spans[0].from, b = spans.at(-1)!.to;
  // Some Markdown constructs (e.g. a list followed by a paragraph) need
  // a blank line after reordering. Never apply a move that merges blocks.
  for (const minBreaks of [1, 2]) {
    let insert = "", anchor = a;
    entries.forEach((entry, i) => {
      if (i) {
        const gap = doc.sliceString(spans[i - 1].to, spans[i].from);
        insert += gap + "\n".repeat(Math.max(0, minBreaks - (gap.match(/\n/g)?.length ?? 0)));
      }
      if (target - first === i) anchor = a + insert.length;
      insert += entry;
    });
    const next = doc.replace(a, b, Text.of(insert.split("\n")));
    const expected = [...blocks.slice(0, first).map(span => doc.sliceString(span.from, span.to)),
      ...entries, ...blocks.slice(last + 1).map(span => doc.sliceString(span.from, span.to))];
    const parsed = editorBlocks(next);
    if (parsed.start === editorBlocks(doc).start && parsed.blocks.length === expected.length &&
        parsed.blocks.every((span, i) => next.sliceString(span.from, span.to) === expected[i])) {
      return { changes: { from: a, to: b, insert }, from: anchor, to: anchor + moved.length };
    }
  }
}
