import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import type { MarginSuggestion } from "../protocol.js";
import { computeInlineDiff, createAiReviewBar, renderInlineDiffSpan } from "./inline-diff.js";
import styles from "./notebook.module.css";

type Rewrite = MarginSuggestion & { patch: NonNullable<MarginSuggestion["patch"]> };
type InlineDraft = MarginSuggestion & { draft: string };
type InlineCard = Rewrite | InlineDraft;

export function isInlineRewrite(item: MarginSuggestion): item is Rewrite {
  return item.patch?.tier === "L2_MARGIN" && item.patch.edits.length > 0;
}

export function isInlineDraft(item: MarginSuggestion): item is InlineDraft {
  return Boolean(item.draft && !item.patch);
}

export function isInlineCard(item: MarginSuggestion): item is InlineCard {
  return isInlineRewrite(item) || isInlineDraft(item);
}

class InlineDiffSpanWidget extends WidgetType {
  constructor(
    private readonly expectedText: string,
    private readonly replacement: string,
    private readonly zh: boolean,
  ) {
    super();
  }

  eq(other: InlineDiffSpanWidget) {
    return (
      this.expectedText === other.expectedText &&
      this.replacement === other.replacement &&
      this.zh === other.zh
    );
  }

  toDOM(view: EditorView) {
    const ops = computeInlineDiff(this.expectedText, this.replacement);
    return renderInlineDiffSpan(view.dom.ownerDocument, ops, this.zh);
  }
}

class RewriteBarWidget extends WidgetType {
  constructor(
    private readonly item: InlineCard,
    private readonly zh: boolean,
    private readonly accept: (item: InlineCard) => void,
    private readonly dismiss: (item: InlineCard) => void,
    private readonly protect?: (term: string, item: InlineCard) => void,
  ) { super(); }

  eq(other: RewriteBarWidget) {
    return this.item === other.item && this.zh === other.zh;
  }

  toDOM(view: EditorView) {
    const doc = view.dom.ownerDocument;
    const rewrite = isInlineRewrite(this.item);
    const firstEdit = rewrite ? this.item.patch.edits[0] : undefined;
    const isPureDelete = Boolean(rewrite && this.item.patch.edits.every(edit => edit.replacement === ""));

    const extraActions: Array<{ label: string; onClick: () => void }> = [];
    if (rewrite && this.protect) {
      const term = firstEdit?.expected_text.trim();
      if (term && term.length <= 24 && !/[\r\n]/.test(term) && firstEdit?.replacement !== "") {
        extraActions.push({
          label: this.zh ? "保护此词" : "Protect term",
          onClick: () => this.protect?.(term, this.item),
        });
      }
    }

    const summary = rewrite
      ? (this.item.note.trim() || firstEdit?.replacement || (this.zh ? "已生成改写建议。" : "Rewrite suggestion ready."))
      : (this.zh ? "AI 草稿预览" : "AI draft preview");

    const bar = createAiReviewBar(doc, {
      ariaLabel: rewrite
        ? (this.zh ? "行内改写建议" : "Inline rewrite suggestion")
        : (this.zh ? "AI 草稿预览" : "AI draft preview"),
      summary,
      showDeleteTag: isPureDelete,
      deleteTagText: this.zh ? "删除此处" : "Remove this text",
      acceptLabel: rewrite ? (this.zh ? "应用" : "Apply") : (this.zh ? "替换指令" : "Replace directive"),
      acceptTooltip: rewrite ? (this.zh ? "接受" : "Accept") : (this.zh ? "替换指令" : "Replace"),
      rejectLabel: this.zh ? "忽略" : "Dismiss",
      rejectTooltip: this.zh ? "忽略" : "Dismiss",
      extraActions,
      onAccept: () => this.accept(this.item),
      onReject: () => this.dismiss(this.item),
      onKeyDown: event => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          this.dismiss(this.item);
          view.focus();
        }
      },
    });

    if (!rewrite && this.item.draft) {
      const wrap = doc.createElement("div");
      wrap.className = styles.inlineDraftWrap;
      wrap.setAttribute("role", "group");
      wrap.setAttribute("aria-label", this.zh ? "AI 草稿预览" : "AI draft preview");
      wrap.setAttribute("contenteditable", "false");
      bar.removeAttribute("role");
      bar.removeAttribute("aria-label");
      wrap.append(bar);
      const preview = doc.createElement("p");
      preview.className = styles.inlineDraftPreview;
      preview.textContent = this.item.draft;
      wrap.append(preview);
      return wrap;
    }

    return bar;
  }
}

const setRewrites = StateEffect.define<DecorationSet>();
export const inlineRewritesField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(previous, tr) {
    // Remove stale controls immediately. React republishes only validated/rebased suggestions.
    if (tr.docChanged) previous = Decoration.none;
    return tr.effects.find(effect => effect.is(setRewrites))?.value ?? previous;
  },
  provide: field => EditorView.decorations.from(field),
});

export function showInlineRewrites(
  view: EditorView,
  items: readonly InlineCard[],
  zh: boolean,
  accept: (item: InlineCard) => void,
  dismiss: (item: InlineCard) => void,
  protect?: (term: string, item: InlineCard) => void,
): void {
  const doc = view.state.doc;
  const ranges = items.flatMap(item => {
    const last = item.line_end ?? item.line_number;
    if (item.line_number < 1 || last < item.line_number || last > doc.lines) return [];
    const from = doc.line(item.line_number).from;
    const to = doc.line(last).to;
    const anchor = doc.sliceString(from, to);
    if (anchor !== item.anchor) return [];
    if (isInlineRewrite(item)) {
      if (item.patch.edits.some(edit => !Number.isInteger(edit.from_offset) ||
          !Number.isInteger(edit.to_offset) || edit.from_offset < 0 || edit.from_offset > edit.to_offset ||
          edit.to_offset > anchor.length || anchor.slice(edit.from_offset, edit.to_offset) !== edit.expected_text)) return [];
      return [
        Decoration.widget({ widget: new RewriteBarWidget(item, zh, accept, dismiss, protect), block: true, side: -1 }).range(from),
        ...item.patch.edits.filter(edit => edit.from_offset < edit.to_offset).map(edit =>
          Decoration.replace({ widget: new InlineDiffSpanWidget(edit.expected_text, edit.replacement, zh) })
            .range(from + edit.from_offset, from + edit.to_offset)),
      ];
    }
    if (!/^\s*(?:\/\/ai|\?\?)\s+\S/.test(anchor)) return [];
    return [
      Decoration.widget({ widget: new RewriteBarWidget(item, zh, accept, dismiss), block: true, side: 1 }).range(to),
    ];
  });
  view.dispatch({ effects: setRewrites.of(Decoration.set(ranges, true)) });
}
