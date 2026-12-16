import {
  Annotation,
  type ChangeDesc,
  type EditorState,
  type Text,
  RangeSetBuilder,
  StateEffect,
  StateField,
  Transaction,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import katex from "katex";
import { isBlockSelected, writingBlockAt, type WritingBlock } from "./writing-blocks.js";
import { inactiveNotebookBlocks } from "./rich-live-preview.js";
import { SLOW_IDLE_MS } from "../engine/review-policy.js";
import type { GardenerPatch } from "../protocol.js";

export const gardenerOrigin = Annotation.define<string>();

export interface ShimmerSpan {
  readonly id: string;
  readonly patchId: string;
  readonly blockId: string;
  readonly from: number;
  readonly to: number;
  readonly originalText: string;
  readonly replacementText: string;
}

export const addShimmerEffect = StateEffect.define<ShimmerSpan[]>();
export const removeShimmerEffect = StateEffect.define<string>();
export const removeCorrectionEffect = StateEffect.define<string>();
const CORRECTION_HISTORY_MAX = 20;

export const correctionHistoryField = StateField.define<readonly ShimmerSpan[]>({
  create: () => [],
  update(previous, tr) {
    let items = previous;
    if (tr.docChanged) items = items.flatMap(item => {
      const from = tr.changes.mapPos(item.from, 1);
      const to = tr.changes.mapPos(item.to, -1);
      return from < to && tr.newDoc.sliceString(from, to) === item.replacementText ? [{ ...item, from, to }] : [];
    });
    for (const effect of tr.effects) {
      if (effect.is(addShimmerEffect)) items = [...items, ...effect.value.filter(item => item.from < item.to)].slice(-CORRECTION_HISTORY_MAX);
      if (effect.is(removeCorrectionEffect)) items = items.filter(item => item.id !== effect.value);
    }
    return items;
  },
  toJSON: items => items,
  fromJSON: (items: readonly ShimmerSpan[]) => items.slice(-CORRECTION_HISTORY_MAX),
});

export function revertCorrection(view: EditorView, id: string): ShimmerSpan | undefined {
  const item = view.state.field(correctionHistoryField, false)?.find(correction => correction.id === id);
  if (!item || view.state.doc.sliceString(item.from, item.to) !== item.replacementText ||
      view.composing || view.compositionStarted || view.state.readOnly) return;
  view.dispatch({
    changes: { from: item.from, to: item.to, insert: item.originalText },
    effects: removeCorrectionEffect.of(id),
    annotations: [gardenerOrigin.of("duya-gardener"), Transaction.addToHistory.of(false)],
  });
  return item;
}

export const shimmerField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(decorations, tr) {
    let next = decorations.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(addShimmerEffect)) {
        const builder = new RangeSetBuilder<Decoration>();
        const items: Array<{ from: number; to: number; dec: Decoration }> = [];
        next.between(0, tr.state.doc.length, (from, to, value) => {
          items.push({ from, to, dec: value });
        });
        for (const span of effect.value) {
          if (span.from < span.to && span.to <= tr.state.doc.length) {
            items.push({
              from: span.from,
              to: span.to,
              dec: Decoration.mark({
                class: "duya-gardener-shimmer",
                attributes: {
                  "data-correction-id": span.id,
                  "data-patch-id": span.patchId,
                  "data-block-id": span.blockId,
                  "data-orig": span.originalText,
                  "data-repl": span.replacementText,
                },
              }),
            });
          }
        }
        items.sort((a, b) => a.from - b.from || a.to - b.to);
        for (const item of items) {
          builder.add(item.from, item.to, item.dec);
        }
        next = builder.finish();
      } else if (effect.is(removeShimmerEffect) || effect.is(removeCorrectionEffect)) {
        const targetId = effect.value;
        const attribute = effect.is(removeShimmerEffect) ? "data-patch-id" : "data-correction-id";
        next = next.update({
          filter: (_from, _to, dec) => dec.spec.attributes?.[attribute] !== targetId,
        });
      }
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

class KatexWidget extends WidgetType {
  constructor(
    private readonly latex: string,
    private readonly displayMode: boolean,
  ) {
    super();
  }

  eq(other: KatexWidget): boolean {
    return other.latex === this.latex && other.displayMode === this.displayMode;
  }

  toDOM(): HTMLElement {
    const el = document.createElement(this.displayMode ? "div" : "span");
    el.className = this.displayMode
      ? "cm-live-math-display"
      : "cm-live-math-inline";
    try {
      el.innerHTML = katex.renderToString(this.latex, {
        displayMode: this.displayMode,
        throwOnError: false,
      });
    } catch {
      el.textContent = this.latex;
    }
    return el;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

class CheckboxWidget extends WidgetType {
  constructor(
    private readonly checked: boolean,
    private readonly pos: number,
  ) {
    super();
  }

  eq(other: CheckboxWidget): boolean {
    return other.checked === this.checked && other.pos === this.pos;
  }

  toDOM(view: EditorView): HTMLElement {
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = this.checked;
    input.className = "cm-live-checkbox";
    input.setAttribute("aria-label", "Toggle task");
    input.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const nextMark = this.checked ? "[ ]" : "[x]";
      view.dispatch({
        changes: { from: this.pos, to: this.pos + 3, insert: nextMark },
      });
    });
    return input;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

interface InlineMatch {
  from: number;
  to: number;
  kind: "bold" | "italic" | "strike" | "code" | "math";
  markerLen: number;
  content: string;
}

function collectInlineMatches(lineText: string, lineFrom: number): InlineMatch[] {
  const matches: InlineMatch[] = [];
  const occupied: Array<{ from: number; to: number }> = [];

  const overlaps = (from: number, to: number) =>
    occupied.some((o) => from < o.to && to > o.from);

  const scan = (
    regex: RegExp,
    kind: InlineMatch["kind"],
    markerLen: number,
  ) => {
    regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(lineText)) !== null) {
      const from = lineFrom + m.index;
      const to = from + m[0].length;
      if (overlaps(from, to)) continue;
      occupied.push({ from, to });
      matches.push({ from, to, kind, markerLen, content: m[1] });
    }
  };

  scan(/`([^`\n]+)`/g, "code", 1);
  scan(/(?<!\\)\$([^$\n]+?)(?<!\\)\$/g, "math", 1);
  scan(/\*\*([^*\n]+)\*\*/g, "bold", 2);
  scan(/~~([^~\n]+)~~/g, "strike", 2);
  scan(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "italic", 1);

  return matches.sort((a, b) => a.from - b.from);
}

const displayMathPresence = new WeakMap<Text, boolean>();
function buildDisplayMathDecorations(state: EditorView["state"]): DecorationSet {
  const doc = state.doc;
  let present = displayMathPresence.get(doc);
  if (present === undefined) {
    present = doc.toString().includes("$$");
    displayMathPresence.set(doc, present);
  }
  if (!present) return Decoration.none;
  const sel = state.selection.main;
  const activeStartLine = doc.lineAt(sel.from).number;
  const activeEndLine = doc.lineAt(sel.to).number;

  const rich = inactiveNotebookBlocks(state);
  let inFence = false;
  let mathStartLine = -1;
  let mathLines: string[] = [];
  const decorations: Array<{ from: number; to: number; dec: Decoration }> = [];

  for (let n = 1; n <= doc.lines; n++) {
    const text = doc.line(n).text;
    const trimmed = text.trim();
    if (/^(?:`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (trimmed === "$$") {
      if (mathStartLine === -1) {
        mathStartLine = n;
        mathLines = [];
      } else {
        const cursorInside =
          activeEndLine >= mathStartLine && activeStartLine <= n;
        if (!cursorInside) {
          const startPos = doc.line(mathStartLine).from;
          const endPos = doc.line(n).to;
          if (!rich.some(block => startPos < block.to && endPos > block.from)) decorations.push({
            from: startPos,
            to: endPos,
            dec: Decoration.replace({
              widget: new KatexWidget(mathLines.join("\n"), true),
              block: true,
            }),
          });
        }
        mathStartLine = -1;
        mathLines = [];
      }
      continue;
    }
    if (mathStartLine !== -1) {
      mathLines.push(text);
    }
  }

  const builder = new RangeSetBuilder<Decoration>();
  for (const d of decorations) {
    builder.add(d.from, d.to, d.dec);
  }
  return builder.finish();
}

export const displayMathField = StateField.define<DecorationSet>({
  create(state) {
    return buildDisplayMathDecorations(state);
  },
  update(value, tr) {
    if (tr.docChanged || tr.selection) {
      return buildDisplayMathDecorations(tr.state);
    }
    return value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

const skippedLineCache = new WeakMap<Text, { skipped: ReadonlySet<number>; codeLines: ReadonlySet<number> }>();

function getSkippedLines(doc: Text) {
  const cached = skippedLineCache.get(doc);
  if (cached) return cached;
  const skipped = new Set<number>();
  const codeLines = new Set<number>();
  const source = doc.toString();
  if (source.includes("```") || source.includes("~~~") || source.includes("$$")) {
    let inFence = false;
    let mathStartLine = -1;
    for (let n = 1; n <= doc.lines; n++) {
      const trimmed = doc.line(n).text.trim();
      if (/^(?:`{3,}|~{3,})/.test(trimmed)) {
        skipped.add(n);
        codeLines.add(n);
        inFence = !inFence;
        continue;
      }
      if (inFence) {
        skipped.add(n);
        codeLines.add(n);
        continue;
      }
      if (trimmed === "$$") {
        skipped.add(n);
        if (mathStartLine === -1) {
          mathStartLine = n;
        } else {
          for (let k = mathStartLine; k <= n; k++) skipped.add(k);
          mathStartLine = -1;
        }
        continue;
      }
      if (mathStartLine !== -1) {
        skipped.add(n);
      }
    }
  }
  const result = { skipped, codeLines };
  skippedLineCache.set(doc, result);
  return result;
}

function buildLivePreviewDecorations(view: EditorView): DecorationSet {
  const { state } = view;
  const doc = state.doc;
  const sel = state.selection.main;
  const activeStartLine = doc.lineAt(sel.from).number;
  const activeEndLine = doc.lineAt(sel.to).number;

  const rich = inactiveNotebookBlocks(state);
  const { skipped: skippedLines, codeLines } = getSkippedLines(doc);

  const decorations: Array<{ from: number; to: number; dec: Decoration }> = [];

  for (const { from, to } of view.visibleRanges) {
    let pos = from;
    while (pos <= to) {
      const line = doc.lineAt(pos);
      pos = line.to + 1;

      if (rich.some(block => line.from >= block.from && line.to <= block.to)) continue;
      if (skippedLines.has(line.number)) {
        if (codeLines.has(line.number)) {
          decorations.push({ from: line.from, to: line.from, dec: Decoration.line({ class: "cm-live-codeblock" }) });
        }
        continue;
      }
      const editing = line.number >= activeStartLine && line.number <= activeEndLine;

      const text = line.text;

      // Keep the typographic hierarchy even while editing heading syntax.
      const headingMatch = /^ {0,3}(#{1,6})(?:[ \t]+|$)/.exec(text);
      if (headingMatch) {
        const level = headingMatch[1].length;
        decorations.push({
          from: line.from,
          to: line.from,
          dec: Decoration.line({ class: `cm-live-h${level}` }),
        });
        if (!editing) decorations.push({
          from: line.from,
          to: line.from + headingMatch[0].length,
          dec: Decoration.replace({}),
        });
      }

      // Blockquote (> ): keep border styling active while editing to prevent horizontal shift.
      const quoteMatch = /^>\s?/.exec(text);
      if (quoteMatch) {
        decorations.push({
          from: line.from,
          to: line.from,
          dec: Decoration.line({ class: "cm-live-quote" }),
        });
        if (!editing) decorations.push({
          from: line.from,
          to: line.from + quoteMatch[0].length,
          dec: Decoration.replace({}),
        });
      }

      const hiddenLinks: Array<{ from: number; to: number }> = [];
      const inlines = collectInlineMatches(text, line.from);
      for (const match of text.matchAll(/(?<![!\\])\[([^\]\n]+)\]\(([^()\n]+)\)/gu)) {
        const from = line.from + match.index;
        const to = from + match[0].length;
        if (inlines.some(item => item.kind === "code" && item.from <= from && item.to >= to)) continue;
        if (state.selection.ranges.some(range => range.from <= to && range.to >= from)) continue;
        const labelStart = from + 1;
        const labelEnd = labelStart + match[1].length;
        hiddenLinks.push({ from, to });
        decorations.push(
          { from, to: labelStart, dec: Decoration.replace({}) },
          { from: labelStart, to: labelEnd, dec: Decoration.mark({ class: "cm-live-link", attributes: { "data-notebook-link": match[2] } }) },
          { from: labelEnd, to, dec: Decoration.replace({}) },
        );
      }
      if (editing) continue;

      // Horizontal rule (*** / --- / ___), avoiding Setext heading underlines right below text.
      if (/^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(text) &&
          (text.trimStart().startsWith("*") || line.number === 1 || !doc.line(line.number - 1).text.trim())) {
        decorations.push(
          { from: line.from, to: line.from, dec: Decoration.line({ class: "cm-live-hr" }) },
          { from: line.from, to: line.to, dec: Decoration.replace({}) },
        );
        continue;
      }

      // Task checkbox (- [ ] or - [x])
      const taskMatch = /^(\s*[-*+]\s+)(\[[ xX]\])(\s+)/.exec(text);
      if (taskMatch) {
        const boxStart = line.from + taskMatch[1].length;
        const checked = taskMatch[2].toLowerCase() === "[x]";
        decorations.push({
          from: boxStart,
          to: boxStart + 3,
          dec: Decoration.replace({
            widget: new CheckboxWidget(checked, boxStart),
          }),
        });
      }

      // Inline formatting & inline math
      for (const item of inlines) {
        if (hiddenLinks.some(link => item.from < link.to && item.to > link.from)) continue;
        if (item.kind === "math") {
          decorations.push({
            from: item.from,
            to: item.to,
            dec: Decoration.replace({
              widget: new KatexWidget(item.content, false),
            }),
          });
        } else {
          const cls = `cm-live-${item.kind}`;
          decorations.push({
            from: item.from,
            to: item.from + item.markerLen,
            dec: Decoration.replace({}),
          });
          decorations.push({
            from: item.from + item.markerLen,
            to: item.to - item.markerLen,
            dec: Decoration.mark({ class: cls }),
          });
          decorations.push({
            from: item.to - item.markerLen,
            to: item.to,
            dec: Decoration.replace({}),
          });
        }
      }
    }
  }

  decorations.sort((a, b) => a.from - b.from || a.to - b.to);
  const builder = new RangeSetBuilder<Decoration>();
  for (const d of decorations) {
    builder.add(d.from, d.to, d.dec);
  }
  return builder.finish();
}

export const livePreviewPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildLivePreviewDecorations(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet || update.viewportChanged) {
        this.decorations = buildLivePreviewDecorations(update.view);
      }
    }
  },
  {
    decorations: (v) => v.decorations,
  },
);

export interface BlockSettlePayload {
  readonly rev: number;
  readonly blockId: string;
  readonly blockStartPos: number;
  readonly firstLine: number;
  readonly lastLine: number;
  readonly targetText: string;
  readonly prevBlocks: string[];
}

export interface RevisionRecord {
  readonly rev: number;
  readonly changes: ChangeDesc;
}

/** Rebase only a still-identical, inactive Markdown block; truncated history fails closed. */
export function rebaseWritingBlock(
  state: EditorState, from: number, expected: string, baseRev: number, currentRev: number,
  revHistory: readonly RevisionRecord[], canBeSelected = false,
): WritingBlock | undefined {
  if (baseRev > currentRev) return;
  let to = from + expected.length;
  let nextRev = baseRev + 1;
  for (const record of revHistory) {
    if (record.rev <= baseRev) continue;
    if (record.rev !== nextRev++) return;
    from = record.changes.mapPos(from, 1);
    to = record.changes.mapPos(to, -1);
  }
  if (nextRev !== currentRev + 1 || from < 0 || to < from || to > state.doc.length ||
      state.doc.sliceString(from, to) !== expected) return;
  const block = writingBlockAt(state.doc, from, state);
  if (block?.from === from && block.to === to && (canBeSelected || !isBlockSelected(state, block))) return block;
}

export interface ZoneTrackerCallbacks {
  onRevisionChange(rev: number, changes: ChangeDesc, isGardener: boolean, previousDoc: Text): void;
  onBlockSettled(payload: BlockSettlePayload): void;
  onDocIdle(rev: number, fullText: string): void;
  onCursorEnterBlock(blockId: string): void;
}

/**
 * Tracks Hot/Cold zones, enforces active-block isolation, and emits
 * `onBlockSettled` / `onDocIdle` events with monotonic document revisions.
 */
export function createHotColdZonePlugin(callbacks: ZoneTrackerCallbacks) {
  return ViewPlugin.fromClass(
    class {
      private rev = 0;
      private activeLine: number;
      private dirtyBlock: WritingBlock | undefined;
      private continuationLine: number | undefined;
      private settleTimer: ReturnType<typeof setTimeout> | null = null;
      private idleTimer: ReturnType<typeof setTimeout> | null = null;
      private sentenceTimer: ReturnType<typeof setTimeout> | null = null;
      private pendingSettle: WritingBlock | undefined;

      constructor(private view: EditorView) {
        this.activeLine = view.state.doc.lineAt(view.state.selection.main.head).number;
      }

      update(update: ViewUpdate) {
        const isGardenerTx = update.transactions.some(
          (tr) => tr.annotation(gardenerOrigin) === "duya-gardener",
        );

        const doc = update.state.doc;
        const nextLine = doc.lineAt(update.state.selection.main.head).number;
        const splitLine = update.docChanged && doc.lines > update.startState.doc.lines &&
          nextLine > this.activeLine;
        const previousLine = this.activeLine;
        const softBreak = update.transactions.some(tr => tr.isUserEvent("input.type.soft-break"));
        if (softBreak) this.continuationLine = nextLine;
        else if (update.docChanged || nextLine !== previousLine) this.continuationLine = undefined;
        if (update.docChanged) {
          this.rev += 1;
          callbacks.onRevisionChange(this.rev, update.changes, isGardenerTx, update.startState.doc);
          if (!isGardenerTx) {
            if (this.sentenceTimer) clearTimeout(this.sentenceTimer);
            this.sentenceTimer = null;
            let insertedText = "";
            update.changes.iterChanges((_from, _to, _fromB, _toB, text) => { insertedText += text.toString(); });
            const line = doc.lineAt(update.state.selection.main.head);
            const beforeCursor = line.text.slice(0, update.state.selection.main.head - line.from);
            const sentenceEnd = /[.!?。！？…]["'”’」』）》】)\]]*$/u;
            const boundaryTyped = sentenceEnd.test(insertedText) || /^["'”’」』）》】)\]]+$/u.test(insertedText);
            if (boundaryTyped && sentenceEnd.test(beforeCursor)) {
              const snapshot = doc.toString();
              const cursor = update.state.selection.main.head;
              const settle = () => {
                this.sentenceTimer = null;
                if (this.view.state.doc.toString() !== snapshot || this.view.state.selection.main.head !== cursor) return;
                if (this.view.composing || this.view.compositionStarted) {
                  this.sentenceTimer = setTimeout(settle, 100);
                  return;
                }
                const block = writingBlockAt(this.view.state.doc, cursor, this.view.state);
                if (block) this.emitSettle(block);
              };
              this.sentenceTimer = setTimeout(settle, 700);
            }
            const previousBlock = this.dirtyBlock;
            this.dirtyBlock = writingBlockAt(doc, splitLine ? doc.line(previousLine).to : update.state.selection.main.head, update.state)
              ?? (previousBlock && !update.changes.touchesRange(previousBlock.from, previousBlock.to)
                ? writingBlockAt(doc, update.changes.mapPos(previousBlock.from, 1), update.state) : undefined);
            this.scheduleDocIdle(doc.toString());
          } else if (this.dirtyBlock) {
            this.dirtyBlock = writingBlockAt(doc, update.changes.mapPos(this.dirtyBlock.from, 1), update.state);
          }
          if (this.pendingSettle && this.settleTimer) {
            const pending = this.pendingSettle;
            const from = update.changes.mapPos(pending.from, 1);
            const to = update.changes.mapPos(pending.to, -1);
            const next = from <= to ? writingBlockAt(doc, from, update.state) : undefined;
            if (next?.from === from && next.to === to &&
                doc.sliceString(from, to) === update.startState.doc.sliceString(pending.from, pending.to)) {
              this.pendingSettle = next;
            } else {
              clearTimeout(this.settleTimer);
              this.settleTimer = null;
              this.pendingSettle = undefined;
            }
          }
        }

        if (nextLine !== this.activeLine) {
          this.activeLine = nextLine;
          callbacks.onCursorEnterBlock(`line-${nextLine}`);
        }
        if (this.pendingSettle && isBlockSelected(update.state, this.pendingSettle)) {
          clearTimeout(this.settleTimer ?? undefined);
          this.settleTimer = null;
          this.dirtyBlock = this.pendingSettle;
          this.pendingSettle = undefined;
        }
        if (!isGardenerTx && this.dirtyBlock && this.continuationLine !== nextLine && !isBlockSelected(update.state, this.dirtyBlock)) {
          const completed = this.dirtyBlock;
          this.dirtyBlock = undefined;
          if (splitLine) this.emitSettle(completed);
          else this.scheduleSettle(completed);
        }
      }

      private scheduleSettle(block: WritingBlock) {
        if (this.settleTimer) clearTimeout(this.settleTimer);
        this.pendingSettle = block;
        this.settleTimer = setTimeout(() => {
          this.settleTimer = null;
          const pending = this.pendingSettle;
          this.pendingSettle = undefined;
          if (pending && !isBlockSelected(this.view.state, pending)) this.emitSettle(pending);
        }, 1200);
      }

      private scheduleDocIdle(fullText: string) {
        if (this.idleTimer) clearTimeout(this.idleTimer);
        const revSnapshot = this.rev;
        this.idleTimer = setTimeout(() => {
          this.idleTimer = null;
          callbacks.onDocIdle(revSnapshot, fullText);
        }, SLOW_IDLE_MS);
      }

      private emitSettle(block: WritingBlock) {
        const doc = this.view.state.doc;
        if (block.from < 0 || block.to > doc.length || writingBlockAt(doc, block.from, this.view.state)?.to !== block.to) return;
        const text = doc.sliceString(block.from, block.to);
        if (!text.trim()) return;
        const prevBlocks: string[] = [];
        for (let n = Math.max(1, block.firstLine - 2); n < block.firstLine; n++) {
          const txt = doc.line(n).text.trim();
          if (txt) prevBlocks.push(txt);
        }

        callbacks.onBlockSettled({
          rev: this.rev,
          blockId: `line-${block.firstLine}`,
          blockStartPos: block.from,
          firstLine: block.firstLine,
          lastLine: block.lastLine,
          targetText: text,
          prevBlocks,
        });
      }

      destroy() {
        if (this.settleTimer) clearTimeout(this.settleTimer);
        if (this.idleTimer) clearTimeout(this.idleTimer);
        if (this.sentenceTimer) clearTimeout(this.sentenceTimer);
      }
    },
  );
}

/**
 * Map a GardenerPatch from `base_rev` to the current document via ChangeDesc history,
 * reject if it touches the active hot-zone line or fails anchor check, and apply
 * on the Split Undo Stack (`addToHistory: false`).
 */
export function applyGardenerPatchToView(params: {
  view: EditorView;
  patch: GardenerPatch;
  blockStartAtBaseRev: number;
  blockEndAtBaseRev?: number;
  revHistory: readonly RevisionRecord[];
  userLockedBlocks: ReadonlySet<string>;
}): { applied: boolean; shimmers: ShimmerSpan[] } {
  const { view, patch, blockStartAtBaseRev, revHistory, userLockedBlocks } = params;
  if (patch.tier !== "L1_SILENT" || userLockedBlocks.has(patch.block_id) ||
      view.composing || view.compositionStarted || view.state.readOnly) {
    return { applied: false, shimmers: [] };
  }

  let mappedBlockStart = blockStartAtBaseRev;
  let mappedBlockEnd = params.blockEndAtBaseRev;
  for (const record of revHistory) {
    if (record.rev > patch.base_rev) {
      mappedBlockStart = record.changes.mapPos(mappedBlockStart, 1);
      if (mappedBlockEnd !== undefined) mappedBlockEnd = record.changes.mapPos(mappedBlockEnd, -1);
    }
  }

  const doc = view.state.doc;
  if (mappedBlockStart < 0 || mappedBlockStart > doc.length) {
    return { applied: false, shimmers: [] };
  }
  const targetLine = doc.lineAt(mappedBlockStart);
  const targetBlock = { from: targetLine.from, to: mappedBlockEnd ?? targetLine.to };
  if (targetBlock.to > doc.length || targetBlock.to < targetBlock.from || isBlockSelected(view.state, targetBlock)) {
    return { applied: false, shimmers: [] };
  }

  const changes: Array<{ from: number; to: number; insert: string }> = [];
  const shimmers: ShimmerSpan[] = [];
  let deltaAcc = 0;

  const sortedEdits = [...patch.edits].sort((a, b) => a.from_offset - b.from_offset);
  for (const edit of sortedEdits) {
    let from = blockStartAtBaseRev + edit.from_offset;
    let to = blockStartAtBaseRev + edit.to_offset;
    for (const record of revHistory) {
      if (record.rev > patch.base_rev) {
        from = record.changes.mapPos(from, 1);
        to = record.changes.mapPos(to, -1);
      }
    }
    if (from < targetBlock.from || to < from || to > targetBlock.to || (changes.at(-1)?.to ?? 0) > from) {
      return { applied: false, shimmers: [] };
    }
    const actual = doc.sliceString(from, to);
    if (actual !== edit.expected_text) {
      return { applied: false, shimmers: [] };
    }
    changes.push({ from, to, insert: edit.replacement });
    const newFrom = from + deltaAcc;
    const newTo = newFrom + edit.replacement.length;
    deltaAcc += edit.replacement.length - (to - from);
    shimmers.push({
      id: `${patch.patch_id}:${shimmers.length}`,
      patchId: patch.patch_id,
      blockId: patch.block_id,
      from: newFrom,
      to: newTo,
      originalText: edit.expected_text,
      replacementText: edit.replacement,
    });
  }

  view.dispatch({
    changes,
    effects: addShimmerEffect.of(shimmers),
    annotations: [
      gardenerOrigin.of("duya-gardener"),
      Transaction.addToHistory.of(false),
    ],
  });

  setTimeout(() => {
    try {
      view.dispatch({
        effects: removeShimmerEffect.of(patch.patch_id),
        annotations: [
          gardenerOrigin.of("duya-gardener"),
          Transaction.addToHistory.of(false),
        ],
      });
    } catch {
      // View may already be destroyed when note switched.
    }
  }, 3000);

  return { applied: true, shimmers };
}
