import {
  Annotation,
  type ChangeDesc,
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
import type { GardenerPatch } from "../protocol.js";

export const gardenerOrigin = Annotation.define<string>();

export interface ShimmerSpan {
  readonly patchId: string;
  readonly blockId: string;
  readonly from: number;
  readonly to: number;
  readonly originalText: string;
  readonly replacementText: string;
}

export const addShimmerEffect = StateEffect.define<ShimmerSpan[]>();
export const removeShimmerEffect = StateEffect.define<string>();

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
      } else if (effect.is(removeShimmerEffect)) {
        const targetId = effect.value;
        next = next.update({
          filter: (_from, _to, dec) =>
            dec.spec.attributes?.["data-patch-id"] !== targetId,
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

function buildDisplayMathDecorations(state: EditorView["state"]): DecorationSet {
  const doc = state.doc;
  const sel = state.selection.main;
  const activeStartLine = doc.lineAt(sel.from).number;
  const activeEndLine = doc.lineAt(sel.to).number;

  let inFence = false;
  let mathStartLine = -1;
  let mathLines: string[] = [];
  const decorations: Array<{ from: number; to: number; dec: Decoration }> = [];

  for (let n = 1; n <= doc.lines; n++) {
    const text = doc.line(n).text;
    const trimmed = text.trim();
    if (trimmed.startsWith("```")) {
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
          decorations.push({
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

function buildLivePreviewDecorations(view: EditorView): DecorationSet {
  const { state } = view;
  const doc = state.doc;
  const sel = state.selection.main;
  const activeStartLine = doc.lineAt(sel.from).number;
  const activeEndLine = doc.lineAt(sel.to).number;

  // Determine fenced code blocks & display math blocks so single-line ViewPlugin skips them
  const skippedLines = new Set<number>();
  let inFence = false;
  let mathStartLine = -1;

  for (let n = 1; n <= doc.lines; n++) {
    const trimmed = doc.line(n).text.trim();
    if (trimmed.startsWith("```")) {
      skippedLines.add(n);
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      skippedLines.add(n);
      continue;
    }
    if (trimmed === "$$") {
      skippedLines.add(n);
      if (mathStartLine === -1) {
        mathStartLine = n;
      } else {
        for (let k = mathStartLine; k <= n; k++) skippedLines.add(k);
        mathStartLine = -1;
      }
      continue;
    }
    if (mathStartLine !== -1) {
      skippedLines.add(n);
    }
  }

  const decorations: Array<{ from: number; to: number; dec: Decoration }> = [];

  for (const { from, to } of view.visibleRanges) {
    let pos = from;
    while (pos <= to) {
      const line = doc.lineAt(pos);
      pos = line.to + 1;

      if (skippedLines.has(line.number)) continue;
      if (line.number >= activeStartLine && line.number <= activeEndLine) continue;

      const text = line.text;

      // Heading (# .. ###)
      const headingMatch = /^(#{1,3})\s+/.exec(text);
      if (headingMatch) {
        const level = headingMatch[1].length;
        decorations.push({
          from: line.from,
          to: line.from,
          dec: Decoration.line({ class: `cm-live-h${level}` }),
        });
        decorations.push({
          from: line.from,
          to: line.from + headingMatch[0].length,
          dec: Decoration.replace({}),
        });
      }

      // Blockquote (> )
      const quoteMatch = /^>\s?/.exec(text);
      if (quoteMatch) {
        decorations.push({
          from: line.from,
          to: line.from,
          dec: Decoration.line({ class: "cm-live-quote" }),
        });
        decorations.push({
          from: line.from,
          to: line.from + quoteMatch[0].length,
          dec: Decoration.replace({}),
        });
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
      const inlines = collectInlineMatches(text, line.from);
      for (const item of inlines) {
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
  readonly targetText: string;
  readonly prevBlocks: string[];
}

export interface RevisionRecord {
  readonly rev: number;
  readonly changes: ChangeDesc;
}

export interface ZoneTrackerCallbacks {
  onRevisionChange(rev: number, changes: ChangeDesc): void;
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
      private dirtyLine: number | null = null;
      private settleTimer: ReturnType<typeof setTimeout> | null = null;
      private idleTimer: ReturnType<typeof setTimeout> | null = null;
      private pendingSettleLine: number | null = null;

      constructor(private view: EditorView) {
        this.activeLine = view.state.doc.lineAt(view.state.selection.main.head).number;
      }

      update(update: ViewUpdate) {
        const isGardenerTx = update.transactions.some(
          (tr) => tr.annotation(gardenerOrigin) === "duya-gardener",
        );

        if (update.docChanged) {
          this.rev += 1;
          callbacks.onRevisionChange(this.rev, update.changes);
          if (!isGardenerTx) {
            const headLine = update.state.doc.lineAt(update.state.selection.main.head).number;
            this.dirtyLine = headLine;
            this.scheduleDocIdle(update.state.doc.toString());
          }
        }

        const nextLine = update.state.doc.lineAt(update.state.selection.main.head).number;
        if (nextLine !== this.activeLine) {
          const prevLine = this.activeLine;
          this.activeLine = nextLine;
          callbacks.onCursorEnterBlock(`line-${nextLine}`);

          // Cancel pending settle if cursor returned to the same block
          if (this.pendingSettleLine === nextLine && this.settleTimer) {
            clearTimeout(this.settleTimer);
            this.settleTimer = null;
            this.pendingSettleLine = null;
          }

          if (!isGardenerTx && this.dirtyLine !== null && prevLine === this.dirtyLine) {
            const lineCountGrew = update.state.doc.lines > update.startState.doc.lines;
            const settledLineNumber = prevLine;
            this.dirtyLine = null;

            if (lineCountGrew && nextLine > prevLine) {
              // User pressed Enter to move to next paragraph: settle immediately
              this.emitSettle(settledLineNumber);
            } else {
              this.scheduleSettle(settledLineNumber);
            }
          }
        }
      }

      private scheduleSettle(lineNumber: number) {
        if (this.settleTimer) clearTimeout(this.settleTimer);
        this.pendingSettleLine = lineNumber;
        this.settleTimer = setTimeout(() => {
          this.settleTimer = null;
          this.pendingSettleLine = null;
          if (this.activeLine !== lineNumber) {
            this.emitSettle(lineNumber);
          }
        }, 1200);
      }

      private scheduleDocIdle(fullText: string) {
        if (this.idleTimer) clearTimeout(this.idleTimer);
        const revSnapshot = this.rev;
        this.idleTimer = setTimeout(() => {
          this.idleTimer = null;
          callbacks.onDocIdle(revSnapshot, fullText);
        }, 18_000);
      }

      private emitSettle(lineNumber: number) {
        const doc = this.view.state.doc;
        if (lineNumber < 1 || lineNumber > doc.lines) return;
        const line = doc.line(lineNumber);
        if (!line.text.trim()) return;

        const prevBlocks: string[] = [];
        for (let n = Math.max(1, lineNumber - 2); n < lineNumber; n++) {
          const txt = doc.line(n).text.trim();
          if (txt) prevBlocks.push(txt);
        }

        callbacks.onBlockSettled({
          rev: this.rev,
          blockId: `line-${lineNumber}`,
          blockStartPos: line.from,
          targetText: line.text,
          prevBlocks,
        });
      }

      destroy() {
        if (this.settleTimer) clearTimeout(this.settleTimer);
        if (this.idleTimer) clearTimeout(this.idleTimer);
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
  revHistory: readonly RevisionRecord[];
  userLockedBlocks: ReadonlySet<string>;
}): { applied: boolean; shimmers: ShimmerSpan[] } {
  const { view, patch, blockStartAtBaseRev, revHistory, userLockedBlocks } = params;
  if (userLockedBlocks.has(patch.block_id)) {
    return { applied: false, shimmers: [] };
  }

  let mappedBlockStart = blockStartAtBaseRev;
  for (const record of revHistory) {
    if (record.rev > patch.base_rev) {
      mappedBlockStart = record.changes.mapPos(mappedBlockStart, 1);
    }
  }

  const doc = view.state.doc;
  const activeLine = doc.lineAt(view.state.selection.main.head).number;
  if (mappedBlockStart < 0 || mappedBlockStart > doc.length) {
    return { applied: false, shimmers: [] };
  }
  const targetLine = doc.lineAt(mappedBlockStart).number;
  if (targetLine === activeLine) {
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
    if (from < 0 || to < from || to > doc.length) {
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
