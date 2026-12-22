import katex from "katex";
import styles from "./ai-edit.module.css";

export interface DiffOp {
  readonly type: "equal" | "delete" | "insert";
  readonly text: string;
}

const TOKEN_RE =
  /\\?\$\$[\s\S]*?\\?\$\$|\\\$(?:[^$\n\\]|\\.)+?\\\$|(?<!\\)\$(?:[^$\n\\]|\\.)+?(?<!\\)\$|`[^`\n]+`|\r\n|\n|[A-Za-z0-9_]+|[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]|[ \t]+|./g;

function tokenize(text: string): string[] {
  if (!text) return [];
  return text.match(TOKEN_RE) ?? [];
}

function coalesce(ops: DiffOp[]): DiffOp[] {
  const out: DiffOp[] = [];
  for (const op of ops) {
    if (!op.text) continue;
    const prev = out[out.length - 1];
    if (prev && prev.type === op.type) {
      out[out.length - 1] = { type: prev.type, text: prev.text + op.text };
    } else {
      out.push(op);
    }
  }
  return out;
}

function lcsDiff(a: readonly string[], b: readonly string[]): DiffOp[] {
  const m = a.length;
  const n = b.length;
  if (m === 0) return b.length ? [{ type: "insert", text: b.join("") }] : [];
  if (n === 0) return a.length ? [{ type: "delete", text: a.join("") }] : [];

  // Keep memory/CPU bounded for very large multi-paragraph edits.
  if (m * n > 240_000) {
    return [
      { type: "delete", text: a.join("") },
      { type: "insert", text: b.join("") },
    ];
  }

  const stride = n + 1;
  const dp = new Uint16Array((m + 1) * stride);
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)] + 1;
      } else {
        const down = dp[(i + 1) * stride + j];
        const right = dp[i * stride + (j + 1)];
        dp[i * stride + j] = down >= right ? down : right;
      }
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ type: "equal", text: a[i] });
      i++;
      j++;
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
      ops.push({ type: "delete", text: a[i] });
      i++;
    } else {
      ops.push({ type: "insert", text: b[j] });
      j++;
    }
  }
  while (i < m) ops.push({ type: "delete", text: a[i++] });
  while (j < n) ops.push({ type: "insert", text: b[j++] });
  return ops;
}

export function computeInlineDiff(before: string, after: string): DiffOp[] {
  if (before === after) {
    return before ? [{ type: "equal", text: before }] : [];
  }
  const a = tokenize(before);
  const b = tokenize(after);

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const prefix = start > 0 ? a.slice(0, start).join("") : "";
  const suffix = endA < a.length ? a.slice(endA).join("") : "";
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);

  const ops: DiffOp[] = [];
  if (prefix) ops.push({ type: "equal", text: prefix });

  // For large multi-line edits, diff by line first so changes stay anchored cleanly.
  if (midA.length * midB.length > 240_000) {
    const linesA = midA.join("").split(/(\n)/);
    const linesB = midB.join("").split(/(\n)/);
    const lineOps = lcsDiff(linesA, linesB);
    for (let k = 0; k < lineOps.length; k++) {
      const cur = lineOps[k];
      const next = lineOps[k + 1];
      if (cur.type === "delete" && next?.type === "insert") {
        ops.push(...lcsDiff(tokenize(cur.text), tokenize(next.text)));
        k++;
      } else {
        ops.push(cur);
      }
    }
  } else {
    ops.push(...lcsDiff(midA, midB));
  }

  if (suffix) ops.push({ type: "equal", text: suffix });
  return coalesce(ops);
}

function makeSvg(doc: Document, pathData: string, viewBox = "0 0 24 24", size = 16, strokeWidth = 2): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = doc.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", String(strokeWidth));
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const path = doc.createElementNS(ns, "path");
  path.setAttribute("d", pathData);
  svg.append(path);
  return svg;
}

export function createAiWandIcon(doc: Document, size = 17): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = doc.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.75");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const paths = [
    "M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z",
    "M20 3v4M22 5h-4",
  ];
  for (const d of paths) {
    const p = doc.createElementNS(ns, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
}

export function createUndoIcon(doc: Document, size = 15): SVGSVGElement {
  return makeSvg(doc, "M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11", "0 0 24 24", size, 1.9);
}

export function createCheckIcon(doc: Document, size = 15): SVGSVGElement {
  return makeSvg(doc, "M20 6 9 17l-5-5", "0 0 24 24", size, 2.3);
}

export function createArrowUpIcon(doc: Document, size = 15): SVGSVGElement {
  return makeSvg(doc, "M12 19V5M5 12l7-7 7 7", "0 0 24 24", size, 2.2);
}

export function createStopIcon(doc: Document, size = 12): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = doc.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "currentColor");
  svg.setAttribute("aria-hidden", "true");
  const rect = doc.createElementNS(ns, "rect");
  rect.setAttribute("x", "3");
  rect.setAttribute("y", "3");
  rect.setAttribute("width", "10");
  rect.setAttribute("height", "10");
  rect.setAttribute("rx", "2");
  svg.append(rect);
  return svg;
}

function renderMathNode(
  doc: Document,
  formula: string,
  displayMode: boolean,
  isInsert: boolean,
  zh: boolean,
): HTMLElement {
  try {
    const html = katex.renderToString(formula, {
      displayMode,
      throwOnError: true,
      strict: "ignore",
      trust: false,
    });
    const span = doc.createElement("span");
    span.className = [
      styles.diffMath,
      displayMode ? styles.diffMathDisplay : "",
      isInsert ? styles.diffMathIns : "",
    ].filter(Boolean).join(" ");
    // Only KaTeX's sanitized output (with trust: false) is assigned here.
    span.innerHTML = html;
    return span;
  } catch {
    const badge = doc.createElement("span");
    badge.className = styles.diffMathInvalid;
    badge.textContent = zh ? "√x 无效的公式" : "√x Invalid formula";
    badge.title = formula;
    return badge;
  }
}

const RICH_SEGMENT_RE =
  /\$\$([\s\S]*?)\$\$|(?<!\\)\$((?:[^$\n\\]|\\.)+?)(?<!\\)\$|`([^`\n]+)`|\*\*([^*\n]+)\*\*/g;

function appendRichText(
  doc: Document,
  parent: HTMLElement,
  text: string,
  kind: "equal" | "insert",
  zh: boolean,
) {
  let lastIndex = 0;
  RICH_SEGMENT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = RICH_SEGMENT_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      const plain = text.slice(lastIndex, match.index);
      if (kind === "insert") {
        const ins = doc.createElement("ins");
        ins.className = styles.diffIns;
        ins.textContent = plain;
        parent.append(ins);
      } else {
        parent.append(doc.createTextNode(plain));
      }
    }
    if (match[1] !== undefined) {
      parent.append(renderMathNode(doc, match[1].trim(), true, kind === "insert", zh));
    } else if (match[2] !== undefined) {
      parent.append(renderMathNode(doc, match[2].trim(), false, kind === "insert", zh));
    } else if (match[3] !== undefined) {
      const code = doc.createElement("code");
      code.className = kind === "insert"
        ? `${styles.diffInlineCode} ${styles.diffInlineCodeIns}`
        : styles.diffInlineCode;
      code.textContent = match[3];
      parent.append(code);
    } else if (match[4] !== undefined) {
      const strong = doc.createElement("strong");
      if (kind === "insert") strong.className = styles.diffIns;
      strong.textContent = match[4];
      parent.append(strong);
    }
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    const tail = text.slice(lastIndex);
    if (kind === "insert") {
      const ins = doc.createElement("ins");
      ins.className = styles.diffIns;
      ins.textContent = tail;
      parent.append(ins);
    } else {
      parent.append(doc.createTextNode(tail));
    }
  }
}

function appendOpContent(
  doc: Document,
  parent: HTMLElement,
  op: DiffOp,
  zh: boolean,
) {
  if (op.type === "delete") {
    const del = doc.createElement("del");
    del.className = styles.diffDel;
    del.textContent = op.text;
    parent.append(del);
    return;
  }
  appendRichText(doc, parent, op.text, op.type, zh);
}

/** Render a full multi-line inline diff directly inside the document flow. */
export function renderInlineDiffBlock(
  doc: Document,
  ops: readonly DiffOp[],
  zh: boolean,
  options?: { prefix?: string; suffix?: string },
): HTMLElement {
  const root = doc.createElement("div");
  root.className = styles.diffBlock;
  root.setAttribute("contenteditable", "false");

  const combined: DiffOp[] = coalesce([
    ...(options?.prefix ? [{ type: "equal" as const, text: options.prefix }] : []),
    ...ops,
    ...(options?.suffix ? [{ type: "equal" as const, text: options.suffix }] : []),
  ]);

  let currentLine = doc.createElement("div");
  currentLine.className = styles.diffLine;
  let rawLineStart = "";

  const flushLine = () => {
    const trimmed = rawLineStart;
    if (/^#{1,6}\s/.test(trimmed)) currentLine.classList.add(styles.diffLineHeading);
    else if (/^>\s/.test(trimmed)) currentLine.classList.add(styles.diffLineQuote);
    if (!currentLine.childNodes.length) currentLine.append(doc.createTextNode("\u200b"));
    root.append(currentLine);
    currentLine = doc.createElement("div");
    currentLine.className = styles.diffLine;
    rawLineStart = "";
  };

  for (const op of combined) {
    // Keep display math $$...$$ together on the same line when inserted.
    if (op.type === "insert" && /^\$\$[\s\S]*\$\$$/.test(op.text.trim())) {
      appendOpContent(doc, currentLine, op, zh);
      continue;
    }
    const parts = op.text.split("\n");
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) flushLine();
      const piece = parts[i];
      if (!piece) continue;
      if (op.type !== "delete" && rawLineStart.length < 8) {
        rawLineStart += piece.slice(0, 8 - rawLineStart.length);
      }
      appendOpContent(doc, currentLine, { type: op.type, text: piece }, zh);
    }
  }
  flushLine();
  return root;
}

/** Render a compact inline diff span replacing modified text inside a single line. */
export function renderInlineDiffSpan(
  doc: Document,
  ops: readonly DiffOp[],
  zh: boolean,
): HTMLElement {
  const wrap = doc.createElement("span");
  wrap.className = styles.diffInlineWrap;
  wrap.setAttribute("contenteditable", "false");
  for (const op of ops) {
    appendOpContent(doc, wrap, op, zh);
  }
  return wrap;
}

export interface AiReviewBarOptions {
  readonly ariaLabel: string;
  readonly summary: string;
  readonly acceptLabel: string;
  readonly acceptTooltip: string;
  readonly rejectLabel: string;
  readonly rejectTooltip: string;
  readonly showDeleteTag?: boolean;
  readonly deleteTagText?: string;
  readonly onAccept: () => void;
  readonly onReject: () => void;
  readonly onKeyDown?: (event: KeyboardEvent) => void;
  readonly extraActions?: ReadonlyArray<{
    readonly label: string;
    readonly onClick: () => void;
  }>;
}

/** Build the rounded review pill bar matching the inline AI confirmation design. */
export function createAiReviewBar(doc: Document, options: AiReviewBarOptions): HTMLElement {
  const bar = doc.createElement("div");
  bar.className = `${styles.aiBar} ${styles.aiReviewBar}`;
  bar.setAttribute("role", "group");
  bar.setAttribute("aria-label", options.ariaLabel);
  bar.setAttribute("contenteditable", "false");

  const icon = doc.createElement("span");
  icon.className = styles.aiBarIcon;
  icon.append(createAiWandIcon(doc, 17));
  bar.append(icon);

  const text = doc.createElement("span");
  text.className = styles.aiBarText;
  text.textContent = options.summary;
  bar.append(text);

  if (options.showDeleteTag && options.deleteTagText) {
    const tag = doc.createElement("span");
    tag.className = styles.aiBarDeleteTag;
    tag.textContent = options.deleteTagText;
    bar.append(tag);
  }

  for (const action of options.extraActions ?? []) {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = styles.aiBarExtraBtn;
    btn.textContent = action.label;
    btn.addEventListener("mousedown", event => event.preventDefault());
    btn.addEventListener("click", () => action.onClick());
    bar.append(btn);
  }

  const actions = doc.createElement("div");
  actions.className = styles.aiBarActions;

  const makeCircleAction = (params: {
    ariaLabel: string;
    tooltip: string;
    className: string;
    iconNode: SVGSVGElement;
    onClick: () => void;
  }) => {
    const wrap = doc.createElement("span");
    wrap.className = styles.aiActionWrap;

    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = `${styles.aiCircleBtn} ${params.className}`;
    btn.setAttribute("aria-label", params.ariaLabel);
    btn.append(params.iconNode);
    btn.addEventListener("mousedown", event => event.preventDefault());
    btn.addEventListener("click", () => params.onClick());

    const tip = doc.createElement("span");
    tip.className = styles.aiTooltip;
    tip.setAttribute("aria-hidden", "true");
    tip.textContent = params.tooltip;

    wrap.append(btn, tip);
    return wrap;
  };

  actions.append(
    makeCircleAction({
      ariaLabel: options.rejectLabel,
      tooltip: options.rejectTooltip,
      className: styles.aiCircleReject,
      iconNode: createUndoIcon(doc, 15),
      onClick: options.onReject,
    }),
    makeCircleAction({
      ariaLabel: options.acceptLabel,
      tooltip: options.acceptTooltip,
      className: styles.aiCircleAccept,
      iconNode: createCheckIcon(doc, 15),
      onClick: options.onAccept,
    }),
  );

  bar.append(actions);

  if (options.onKeyDown) {
    bar.addEventListener("keydown", options.onKeyDown);
  }

  return bar;
}
