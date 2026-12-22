import { isolateHistory } from "@codemirror/commands";
import { Prec, StateEffect, StateField, Transaction, type EditorState } from "@codemirror/state";
import { Decoration, EditorView, keymap, WidgetType, type DecorationSet } from "@codemirror/view";
import {
  computeInlineDiff,
  createAiReviewBar,
  createAiWandIcon,
  createArrowUpIcon,
  createStopIcon,
  renderInlineDiffBlock,
} from "./inline-diff.js";
import styles from "./ai-edit.module.css";

export type AiEditSession =
  | {
      readonly phase: "input";
      readonly from: number;
      readonly to: number;
      readonly selectedText: string;
      readonly initialPrompt?: string;
    }
  | {
      readonly phase: "loading";
      readonly from: number;
      readonly to: number;
      readonly selectedText: string;
      readonly instruction: string;
      readonly requestId: string;
    }
  | {
      readonly phase: "review";
      readonly from: number;
      readonly to: number;
      readonly selectedText: string;
      readonly replacement: string;
      readonly summary: string;
      readonly instruction: string;
      readonly requestId: string;
    }
  | {
      readonly phase: "notice";
      readonly from: number;
      readonly to: number;
      readonly selectedText: string;
      readonly message: string;
      readonly isError?: boolean;
      readonly instruction?: string;
    };

export interface AiEditCallbacks {
  readonly zh: boolean;
  readonly onSubmit: (from: number, to: number, selectedText: string, instruction: string) => void;
  readonly onCancelLoading: (requestId: string) => void;
  readonly onAccept?: () => void;
  readonly onDismiss?: () => void;
}

const setAiEditEffect = StateEffect.define<AiEditSession | null>();

export function getAiEditSession(state: EditorState): AiEditSession | null {
  return state.field(aiEditField, false) ?? null;
}

export function isRangeInAiEdit(state: EditorState, from: number, to: number): boolean {
  const session = getAiEditSession(state);
  if (!session) return false;
  return session.from <= to && session.to >= from;
}

class PromptBarWidget extends WidgetType {
  constructor(
    private readonly session: Extract<AiEditSession, { phase: "input" }>,
    private readonly callbacks: AiEditCallbacks,
  ) {
    super();
  }

  eq(other: PromptBarWidget) {
    return (
      this.session.from === other.session.from &&
      this.session.to === other.session.to &&
      this.session.selectedText === other.session.selectedText &&
      this.session.initialPrompt === other.session.initialPrompt &&
      this.callbacks.zh === other.callbacks.zh
    );
  }

  ignoreEvent() {
    return true;
  }

  toDOM(view: EditorView) {
    const doc = view.dom.ownerDocument;
    const { zh } = this.callbacks;
    const bar = doc.createElement("div");
    bar.className = styles.aiBar;
    bar.setAttribute("role", "group");
    bar.setAttribute("aria-label", zh ? "AI 编辑指令" : "AI edit instruction");
    bar.setAttribute("contenteditable", "false");

    const icon = doc.createElement("span");
    icon.className = styles.aiBarIcon;
    icon.append(createAiWandIcon(doc, 17));

    const input = doc.createElement("input");
    input.type = "text";
    input.className = styles.aiBarInput;
    input.placeholder = zh ? "让 AI 编辑选中的内容…" : "Ask AI to edit selection…";
    input.setAttribute("aria-label", zh ? "编辑指令" : "Edit instruction");
    if (this.session.initialPrompt) input.value = this.session.initialPrompt;

    const submitBtn = doc.createElement("button");
    submitBtn.type = "button";
    submitBtn.className = `${styles.aiCircleBtn} ${styles.aiCircleSubmit}`;
    submitBtn.setAttribute("aria-label", zh ? "提交 AI 编辑" : "Submit AI edit");
    submitBtn.disabled = !input.value.trim();
    submitBtn.append(createArrowUpIcon(doc, 15));

    const syncDisabled = () => {
      submitBtn.disabled = !input.value.trim();
    };

    const submit = () => {
      const instruction = input.value.trim();
      if (!instruction) return;
      if (view.state.doc.sliceString(this.session.from, this.session.to) !== this.session.selectedText) {
        closeAiEdit(view, false);
        return;
      }
      this.callbacks.onSubmit(this.session.from, this.session.to, this.session.selectedText, instruction);
    };

    input.addEventListener("input", syncDisabled);
    input.addEventListener("keydown", event => {
      if (event.isComposing) return;
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        submit();
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeAiEdit(view, true);
        this.callbacks.onDismiss?.();
      }
    });

    submitBtn.addEventListener("mousedown", event => event.preventDefault());
    submitBtn.addEventListener("click", submit);

    bar.append(icon, input, submitBtn);

    queueMicrotask(() => {
      if (input.isConnected) input.focus();
    });

    return bar;
  }
}

class LoadingBarWidget extends WidgetType {
  constructor(
    private readonly session: Extract<AiEditSession, { phase: "loading" }>,
    private readonly callbacks: AiEditCallbacks,
  ) {
    super();
  }

  eq(other: LoadingBarWidget) {
    return this.session.requestId === other.session.requestId && this.callbacks.zh === other.callbacks.zh;
  }

  ignoreEvent() {
    return true;
  }

  toDOM(view: EditorView) {
    const doc = view.dom.ownerDocument;
    const { zh } = this.callbacks;
    const bar = doc.createElement("div");
    bar.className = styles.aiBar;
    bar.setAttribute("role", "status");
    bar.setAttribute("aria-live", "polite");
    bar.setAttribute("aria-label", zh ? "AI 正在处理" : "AI working");
    bar.setAttribute("contenteditable", "false");

    const spinner = doc.createElement("span");
    spinner.className = styles.aiSpinner;
    spinner.setAttribute("aria-hidden", "true");

    const label = doc.createElement("span");
    label.className = `${styles.aiBarText} ${styles.aiBarTextMuted}`;
    label.textContent = zh ? "正在工作..." : "Working...";

    const cancelWrap = doc.createElement("span");
    cancelWrap.className = styles.aiActionWrap;
    const cancelBtn = doc.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = `${styles.aiCircleBtn} ${styles.aiCircleReject}`;
    cancelBtn.setAttribute("aria-label", zh ? "停止" : "Stop");
    cancelBtn.append(createStopIcon(doc, 11));
    cancelBtn.addEventListener("mousedown", event => event.preventDefault());
    cancelBtn.addEventListener("click", () => {
      this.callbacks.onCancelLoading(this.session.requestId);
      closeAiEdit(view, true);
    });
    const tip = doc.createElement("span");
    tip.className = styles.aiTooltip;
    tip.setAttribute("aria-hidden", "true");
    tip.textContent = zh ? "停止" : "Stop";
    cancelWrap.append(cancelBtn, tip);

    bar.append(spinner, label, cancelWrap);
    return bar;
  }
}

class NoticeBarWidget extends WidgetType {
  constructor(
    private readonly session: Extract<AiEditSession, { phase: "notice" }>,
    private readonly callbacks: AiEditCallbacks,
  ) {
    super();
  }

  eq(other: NoticeBarWidget) {
    return (
      this.session.message === other.session.message &&
      this.session.isError === other.session.isError &&
      this.session.instruction === other.session.instruction &&
      this.callbacks.zh === other.callbacks.zh
    );
  }

  ignoreEvent() {
    return true;
  }

  toDOM(view: EditorView) {
    const doc = view.dom.ownerDocument;
    const { zh } = this.callbacks;
    const bar = doc.createElement("div");
    bar.className = styles.aiBar;
    bar.setAttribute("role", "status");
    bar.setAttribute("contenteditable", "false");

    const icon = doc.createElement("span");
    icon.className = `${styles.aiBarIcon} ${styles.aiBarIconMuted}`;
    icon.append(createAiWandIcon(doc, 17));

    const text = doc.createElement("span");
    text.className = this.session.isError
      ? `${styles.aiBarText} ${styles.aiBarError}`
      : `${styles.aiBarText} ${styles.aiBarTextMuted}`;
    text.textContent = this.session.message;

    bar.append(icon, text);

    if (this.session.isError && this.session.instruction) {
      const retryBtn = doc.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = styles.aiBarExtraBtn;
      retryBtn.textContent = zh ? "重试" : "Retry";
      retryBtn.addEventListener("mousedown", event => event.preventDefault());
      retryBtn.addEventListener("click", () => {
        this.callbacks.onSubmit(
          this.session.from,
          this.session.to,
          this.session.selectedText,
          this.session.instruction!,
        );
      });
      bar.append(retryBtn);
    }

    const closeBtn = doc.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = styles.aiBarExtraBtn;
    closeBtn.textContent = zh ? "关闭" : "Close";
    closeBtn.addEventListener("mousedown", event => event.preventDefault());
    closeBtn.addEventListener("click", () => {
      closeAiEdit(view, true);
      this.callbacks.onDismiss?.();
    });
    bar.append(closeBtn);

    return bar;
  }
}

class ReviewBarWidget extends WidgetType {
  constructor(
    private readonly session: Extract<AiEditSession, { phase: "review" }>,
    private readonly callbacks: AiEditCallbacks,
  ) {
    super();
  }

  eq(other: ReviewBarWidget) {
    return (
      this.session.requestId === other.session.requestId &&
      this.session.summary === other.session.summary &&
      this.callbacks.zh === other.callbacks.zh
    );
  }

  ignoreEvent() {
    return true;
  }

  toDOM(view: EditorView) {
    const { zh } = this.callbacks;
    const summary = this.session.summary || (zh ? "已完成 AI 编辑。" : "AI edit ready.");
    return createAiReviewBar(view.dom.ownerDocument, {
      ariaLabel: zh ? "AI 编辑确认" : "AI edit review",
      summary,
      acceptLabel: zh ? "接受" : "Accept",
      acceptTooltip: zh ? "接受" : "Accept",
      rejectLabel: zh ? "撤销" : "Discard",
      rejectTooltip: zh ? "撤销" : "Discard",
      onAccept: () => {
        if (acceptAiEdit(view)) this.callbacks.onAccept?.();
      },
      onReject: () => {
        closeAiEdit(view, true);
        this.callbacks.onDismiss?.();
      },
      onKeyDown: event => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          closeAiEdit(view, true);
          this.callbacks.onDismiss?.();
        }
      },
    });
  }
}

class DiffPreviewWidget extends WidgetType {
  constructor(
    private readonly selectedText: string,
    private readonly replacement: string,
    private readonly prefix: string,
    private readonly suffix: string,
    private readonly zh: boolean,
  ) {
    super();
  }

  eq(other: DiffPreviewWidget) {
    return (
      this.selectedText === other.selectedText &&
      this.replacement === other.replacement &&
      this.prefix === other.prefix &&
      this.suffix === other.suffix &&
      this.zh === other.zh
    );
  }

  ignoreEvent() {
    return true;
  }

  toDOM(view: EditorView) {
    const ops = computeInlineDiff(this.selectedText, this.replacement);
    return renderInlineDiffBlock(view.dom.ownerDocument, ops, this.zh, {
      prefix: this.prefix,
      suffix: this.suffix,
    });
  }
}

function targetHighlightDecorations(
  doc: EditorState["doc"],
  from: number,
  to: number,
) {
  const startLine = doc.lineAt(from);
  const endLine = doc.lineAt(to);
  if (startLine.number === endLine.number) {
    return [Decoration.mark({ class: styles.aiEditTarget }).range(from, to)];
  }
  const decos = [];
  for (let n = startLine.number; n <= endLine.number; n++) {
    decos.push(Decoration.line({ class: styles.aiEditTargetLine }).range(doc.line(n).from));
  }
  return decos;
}

function buildDecorations(
  state: EditorState,
  session: AiEditSession | null,
  callbacks: AiEditCallbacks,
): DecorationSet {
  if (!session) return Decoration.none;
  const doc = state.doc;
  if (session.from < 0 || session.to > doc.length || session.from >= session.to) return Decoration.none;
  if (doc.sliceString(session.from, session.to) !== session.selectedText) return Decoration.none;

  const endLine = doc.lineAt(session.to);
  if (session.phase === "input") {
    return Decoration.set([
      ...targetHighlightDecorations(doc, session.from, session.to),
      Decoration.widget({
        widget: new PromptBarWidget(session, callbacks),
        block: true,
        side: 1,
      }).range(endLine.to),
    ], true);
  }
  if (session.phase === "loading") {
    return Decoration.set([
      ...targetHighlightDecorations(doc, session.from, session.to),
      Decoration.widget({
        widget: new LoadingBarWidget(session, callbacks),
        block: true,
        side: 1,
      }).range(endLine.to),
    ], true);
  }
  if (session.phase === "notice") {
    return Decoration.set([
      ...targetHighlightDecorations(doc, session.from, session.to),
      Decoration.widget({
        widget: new NoticeBarWidget(session, callbacks),
        block: true,
        side: 1,
      }).range(endLine.to),
    ], true);
  }

  const startLine = doc.lineAt(session.from);
  const prefix = doc.sliceString(startLine.from, session.from);
  const suffix = doc.sliceString(session.to, endLine.to);

  return Decoration.set([
    Decoration.widget({
      widget: new ReviewBarWidget(session, callbacks),
      block: true,
      side: -1,
    }).range(startLine.from),
    Decoration.replace({
      widget: new DiffPreviewWidget(session.selectedText, session.replacement, prefix, suffix, callbacks.zh),
      block: true,
    }).range(startLine.from, endLine.to),
  ], true);
}

const callbacksRef = new WeakMap<EditorState, AiEditCallbacks>();

export const aiEditField = StateField.define<AiEditSession | null>({
  create: () => null,
  update(previous, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setAiEditEffect)) return effect.value;
    }
    if (tr.docChanged) return null;
    return previous;
  },
});

export function aiEditExtension(callbacks: AiEditCallbacks) {
  const decoField = StateField.define<DecorationSet>({
    create: state => {
      callbacksRef.set(state, callbacks);
      return buildDecorations(state, state.field(aiEditField, false) ?? null, callbacks);
    },
    update(previous, tr) {
      callbacksRef.set(tr.state, callbacks);
      const prevSession = tr.startState.field(aiEditField, false) ?? null;
      const nextSession = tr.state.field(aiEditField, false) ?? null;
      if (prevSession === nextSession && !tr.docChanged) return previous;
      return buildDecorations(tr.state, nextSession, callbacks);
    },
    provide: field => EditorView.decorations.from(field),
  });

  return [
    aiEditField,
    decoField,
    Prec.high(keymap.of([
      {
        key: "Escape",
        run(view) {
          if (view.compositionStarted) return false;
          const session = getAiEditSession(view.state);
          if (!session) return false;
          if (session.phase === "loading") {
            callbacks.onCancelLoading(session.requestId);
          }
          closeAiEdit(view, true);
          callbacks.onDismiss?.();
          return true;
        },
      },
    ])),
  ];
}

export function openAiEdit(view: EditorView, from: number, to: number, initialPrompt?: string): boolean {
  if (view.state.readOnly || view.compositionStarted || from >= to || from < 0 || to > view.state.doc.length) {
    return false;
  }
  const selectedText = view.state.sliceDoc(from, to);
  if (!selectedText.trim()) return false;
  view.dispatch({
    effects: setAiEditEffect.of({ phase: "input", from, to, selectedText, initialPrompt }),
  });
  return true;
}

export function startAiEditLoading(
  view: EditorView,
  from: number,
  to: number,
  selectedText: string,
  instruction: string,
  requestId: string,
): void {
  view.dispatch({
    effects: setAiEditEffect.of({ phase: "loading", from, to, selectedText, instruction, requestId }),
  });
}

export function setAiEditReview(
  view: EditorView,
  requestId: string,
  replacement: string,
  summary: string,
): boolean {
  const current = getAiEditSession(view.state);
  if (!current || current.phase !== "loading" || current.requestId !== requestId) return false;
  if (view.state.doc.sliceString(current.from, current.to) !== current.selectedText) {
    closeAiEdit(view, false);
    return false;
  }
  view.dispatch({
    effects: setAiEditEffect.of({
      phase: "review",
      from: current.from,
      to: current.to,
      selectedText: current.selectedText,
      replacement,
      summary,
      instruction: current.instruction,
      requestId,
    }),
  });
  return true;
}

export function setAiEditNotice(
  view: EditorView,
  requestId: string,
  message: string,
  isError = false,
): boolean {
  const current = getAiEditSession(view.state);
  if (!current || current.phase !== "loading" || current.requestId !== requestId) return false;
  view.dispatch({
    effects: setAiEditEffect.of({
      phase: "notice",
      from: current.from,
      to: current.to,
      selectedText: current.selectedText,
      message,
      isError,
      instruction: current.instruction,
    }),
  });
  return true;
}

export function closeAiEdit(view: EditorView, restoreSelection = false): void {
  const current = getAiEditSession(view.state);
  if (!current) return;
  const selection =
    restoreSelection && current.from <= view.state.doc.length && current.to <= view.state.doc.length
      ? { anchor: current.from, head: current.to }
      : undefined;
  view.dispatch({
    effects: setAiEditEffect.of(null),
    ...(selection ? { selection } : {}),
  });
  if (restoreSelection) view.focus();
}

export function acceptAiEdit(view: EditorView): boolean {
  const current = getAiEditSession(view.state);
  if (!current || current.phase !== "review" || view.state.readOnly || view.compositionStarted) return false;
  if (view.state.doc.sliceString(current.from, current.to) !== current.selectedText) {
    closeAiEdit(view, false);
    return false;
  }
  view.dispatch({
    changes: { from: current.from, to: current.to, insert: current.replacement },
    selection: { anchor: current.from + current.replacement.length },
    effects: setAiEditEffect.of(null),
    annotations: [isolateHistory.of("full"), Transaction.userEvent.of("input.rewrite")],
  });
  view.focus();
  return true;
}
