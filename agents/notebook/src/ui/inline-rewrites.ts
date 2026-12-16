import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import type { MarginSuggestion } from "../protocol.js";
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

class RewriteWidget extends WidgetType {
  constructor(
    private readonly item: InlineCard,
    private readonly zh: boolean,
    private readonly accept: (item: InlineCard) => void,
    private readonly dismiss: (item: InlineCard) => void,
    private readonly protect?: (term: string, item: InlineCard) => void,
  ) { super(); }

  eq(other: RewriteWidget) {
    return this.item === other.item && this.zh === other.zh;
  }

  toDOM(view: EditorView) {
    const doc = view.dom.ownerDocument;
    const card = doc.createElement("div");
    card.className = styles.inlineRewrite;
    card.setAttribute("role", "group");
    const rewrite = isInlineRewrite(this.item);
    card.setAttribute(
      "aria-label",
      rewrite
        ? (this.zh ? "行内改写建议" : "Inline rewrite suggestion")
        : (this.zh ? "AI 草稿预览" : "AI draft preview"),
    );
    card.setAttribute("contenteditable", "false");

    if (rewrite) {
      for (const edit of this.item.patch.edits) {
        const diff = doc.createElement("div");
        diff.className = styles.inlineRewriteDiff;
        const old = doc.createElement("del");
        old.textContent = edit.expected_text;
        const arrow = doc.createElement("span");
        arrow.textContent = "→";
        arrow.setAttribute("aria-hidden", "true");
        const replacement = doc.createElement("ins");
        replacement.textContent = edit.replacement || (this.zh ? "删除此处" : "Remove this text");
        diff.append(old, arrow, replacement);
        card.append(diff);
      }
      const noteText = this.item.note.trim();
      const firstEdit = this.item.patch.edits[0];
      if (noteText && noteText !== firstEdit?.replacement?.trim() && noteText !== firstEdit?.expected_text?.trim()) {
        const note = doc.createElement("p");
        note.className = styles.inlineRewriteNote;
        note.textContent = noteText;
        card.append(note);
      }
    } else if (this.item.draft) {
      const preview = doc.createElement("p");
      preview.className = styles.inlineDraftPreview;
      preview.textContent = this.item.draft;
      card.append(preview);
    }

    const actions = doc.createElement("div");
    actions.className = styles.inlineRewriteActions;
    const primaryLabel = rewrite ? (this.zh ? "应用" : "Apply") : (this.zh ? "替换指令" : "Replace directive");
    for (const [index, [label, run]] of ([
      [primaryLabel, this.accept],
      [this.zh ? "忽略" : "Dismiss", this.dismiss],
    ] as const).entries()) {
      const button = doc.createElement("button");
      button.type = "button";
      button.className = index === 0 ? `${styles.marginBtn} ${styles.inlineRewriteApply}` : styles.marginBtn;
      button.textContent = label;
      if (index === 0) button.title = "Alt+Enter";
      // Keep editor focus/selection when clicking, but leave keyboard activation available.
      button.addEventListener("mousedown", event => event.preventDefault());
      button.addEventListener("click", () => run(this.item));
      actions.append(button);
    }
    if (rewrite && this.protect) {
      const term = this.item.patch.edits[0]?.expected_text.trim();
      if (term && term.length <= 24 && !/[\r\n]/.test(term) && this.item.patch.edits[0]?.replacement !== "") {
        const protectBtn = doc.createElement("button");
        protectBtn.type = "button";
        protectBtn.className = styles.marginBtn;
        protectBtn.textContent = this.zh ? "保护此词" : "Protect term";
        protectBtn.addEventListener("mousedown", event => event.preventDefault());
        protectBtn.addEventListener("click", () => this.protect?.(term, this.item));
        actions.append(protectBtn);
      }
    }
    card.addEventListener("keydown", event => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.dismiss(this.item);
        view.focus();
      }
    });
    card.append(actions);
    return card;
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
        ...item.patch.edits.filter(edit => edit.from_offset < edit.to_offset).map(edit =>
          Decoration.mark({ class: styles.inlineRewriteSource }).range(from + edit.from_offset, from + edit.to_offset)),
        Decoration.widget({ widget: new RewriteWidget(item, zh, accept, dismiss, protect), block: true, side: 1 }).range(to),
      ];
    }
    if (!/^\s*(?:\/\/ai|\?\?)\s+\S/.test(anchor)) return [];
    return [
      Decoration.widget({ widget: new RewriteWidget(item, zh, accept, dismiss), block: true, side: 1 }).range(to),
    ];
  });
  view.dispatch({ effects: setRewrites.of(Decoration.set(ranges, true)) });
}
