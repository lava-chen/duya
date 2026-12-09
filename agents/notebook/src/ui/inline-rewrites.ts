import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import type { MarginSuggestion } from "../protocol.js";
import styles from "./notebook.module.css";

type Rewrite = MarginSuggestion & { patch: NonNullable<MarginSuggestion["patch"]> };

export function isInlineRewrite(item: MarginSuggestion): item is Rewrite {
  return item.category === "expression" && item.patch?.tier === "L2_MARGIN" && item.patch.edits.length > 0;
}

class RewriteWidget extends WidgetType {
  constructor(
    private readonly item: Rewrite,
    private readonly zh: boolean,
    private readonly accept: (item: Rewrite) => void,
    private readonly dismiss: (item: Rewrite) => void,
  ) { super(); }

  eq(other: RewriteWidget) {
    return this.item === other.item && this.zh === other.zh;
  }

  toDOM(view: EditorView) {
    const doc = view.dom.ownerDocument;
    const card = doc.createElement("div");
    card.className = styles.inlineRewrite;
    card.setAttribute("role", "group");
    card.setAttribute("aria-label", this.zh ? "行内改写建议" : "Inline rewrite suggestion");
    card.setAttribute("contenteditable", "false");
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
    const actions = doc.createElement("div");
    actions.className = styles.inlineRewriteActions;
    for (const [label, run] of [
      [this.zh ? "采用改写" : "Use rewrite", this.accept],
      [this.zh ? "忽略" : "Dismiss", this.dismiss],
    ] as const) {
      const button = doc.createElement("button");
      button.type = "button";
      button.className = styles.marginBtn;
      button.textContent = label;
      // Keep editor focus/selection when clicking, but leave keyboard activation available.
      button.addEventListener("mousedown", event => event.preventDefault());
      button.addEventListener("click", () => run(this.item));
      actions.append(button);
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

export function showInlineRewrites(view: EditorView, items: readonly Rewrite[], zh: boolean,
  accept: (item: Rewrite) => void, dismiss: (item: Rewrite) => void): void {
  const doc = view.state.doc;
  const ranges = items.flatMap(item => {
    const last = item.line_end ?? item.line_number;
    if (item.line_number < 1 || last < item.line_number || last > doc.lines) return [];
    const from = doc.line(item.line_number).from;
    const to = doc.line(last).to;
    const anchor = doc.sliceString(from, to);
    if (anchor !== item.anchor || item.patch.edits.some(edit => !Number.isInteger(edit.from_offset) ||
        !Number.isInteger(edit.to_offset) || edit.from_offset < 0 || edit.from_offset > edit.to_offset ||
        edit.to_offset > anchor.length || anchor.slice(edit.from_offset, edit.to_offset) !== edit.expected_text)) return [];
    return [
      ...item.patch.edits.filter(edit => edit.from_offset < edit.to_offset).map(edit =>
        Decoration.mark({ class: styles.inlineRewriteSource }).range(from + edit.from_offset, from + edit.to_offset)),
      Decoration.widget({ widget: new RewriteWidget(item, zh, accept, dismiss), block: true, side: 1 }).range(to),
    ];
  });
  view.dispatch({ effects: setRewrites.of(Decoration.set(ranges, true)) });
}
