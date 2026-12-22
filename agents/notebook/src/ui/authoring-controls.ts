import { Prec, StateEffect, StateField, type EditorState, type Text } from "@codemirror/state";
import { EditorView, keymap, placeholder, showTooltip, type Tooltip } from "@codemirror/view";
import { findMarkdownProtectedRanges, type TextSpan } from "../engine/doc-state-mirror.js";
import { blockAt, editorBlocks } from "./editor-blocks.js";
import { notebookBlockControls } from "./block-gutter.js";
import { getAiEditSession } from "./ai-edit-widget.js";
import { createAiWandIcon } from "./inline-diff.js";
import styles from "./authoring-controls.module.css";

const ranges = new WeakMap<Text, readonly TextSpan[]>();
function protectedText(doc: Text, from: number, to: number) {
  // Do not add context controls on exceptionally large notes.
  if (doc.length > 120_000) return true;
  let spans = ranges.get(doc);
  if (!spans) { spans = findMarkdownProtectedRanges(doc.toString(), { includePlainLiterals: false }); ranges.set(doc, spans); }
  return spans.some(span => span.from < to && span.to > from);
}

const inserts: ReadonlyArray<{
  readonly id: string;
  readonly en: string;
  readonly zh: string;
  readonly marker: string;
  readonly insert: string;
  readonly cursor?: number;
  readonly keywords?: readonly string[];
}> = [
  { id: "text", en: "Text", zh: "正文", marker: "Aa", insert: "", keywords: ["p", "paragraph"] },
  { id: "heading", en: "Heading", zh: "标题", marker: "H1", insert: "# ", keywords: ["h1"] },
  { id: "heading2", en: "Heading 2", zh: "二级标题", marker: "H2", insert: "## ", keywords: ["h2"] },
  { id: "heading3", en: "Heading 3", zh: "三级标题", marker: "H3", insert: "### ", keywords: ["h3"] },
  { id: "bullet", en: "Bulleted list", zh: "无序列表", marker: "•", insert: "- ", keywords: ["ul", "list"] },
  { id: "number", en: "Numbered list", zh: "编号列表", marker: "1.", insert: "1. ", keywords: ["ol", "list"] },
  { id: "todo", en: "To-do list", zh: "待办清单", marker: "☐", insert: "- [ ] ", keywords: ["task", "checkbox"] },
  { id: "quote", en: "Quote", zh: "引用", marker: "❝", insert: "> ", keywords: ["bq", "blockquote"] },
  { id: "divider", en: "Divider", zh: "分隔线", marker: "—", insert: "***", keywords: ["hr", "line"] },
  { id: "table", en: "Table", zh: "表格", marker: "▦", insert: "|   |   |\n| --- | --- |\n|   |   |", cursor: 2, keywords: ["grid"] },
  { id: "code", en: "Code block", zh: "代码块", marker: "</>", insert: "```\n\n```", cursor: 4, keywords: ["fence"] },
  { id: "math", en: "Math block", zh: "公式块", marker: "∑", insert: "$$\n\n$$", cursor: 3, keywords: ["latex", "formula"] },
  { id: "mermaid", en: "Mermaid diagram", zh: "Mermaid 图", marker: "◇", insert: "```mermaid\nflowchart TD\n\n```", cursor: 24, keywords: ["diagram", "flowchart"] },
  { id: "ai", en: "AI draft prompt", zh: "AI 起草指令", marker: "✦", insert: "//ai ", keywords: ["ai", "draft", "prompt", "write"] },
];

type Insert = typeof inserts[number];
type Menu = { from: number; to: number; choices: readonly Insert[]; selected: number; after?: boolean; prefix?: string; suffix?: string };
const openInsert = StateEffect.define<Menu>();
const dismiss = StateEffect.define<true>();
const chooseIndex = StateEffect.define<number>();
export const refreshAuthoringControls = StateEffect.define<true>();

function slashMenu(state: EditorState, selected = 0): Menu | null {
  const cursor = state.selection.main;
  if (!cursor.empty || state.selection.ranges.length !== 1) return null;
  const line = state.doc.lineAt(cursor.head);
  if (cursor.head !== line.to) return null;
  const match = /^\/([\p{L}\p{N}-]{0,24})$/u.exec(line.text);
  if (!match || protectedText(state.doc, line.from, line.to)) return null;
  const query = match[1].toLowerCase();
  const choices = inserts.filter(item =>
    [item.id, item.en, item.zh, ...(item.keywords ?? [])].some(text => text.toLowerCase().includes(query)));
  return choices.length ? { from: line.from, to: line.to, choices, selected: Math.max(0, Math.min(selected, choices.length - 1)) } : null;
}

function addBlock(view: EditorView, item: Insert, menu: Menu) {
  const prefix = menu.prefix ?? "";
  const suffix = item.insert ? menu.suffix ?? "" : "";
  const anchor = menu.from + prefix.length + ("cursor" in item ? item.cursor : item.insert.length);
  view.dispatch({ changes: { from: menu.from, to: menu.to, insert: prefix + item.insert + suffix },
    selection: { anchor }, effects: dismiss.of(true), userEvent: "input", scrollIntoView: true });
  view.focus();
}

const formats: ReadonlyArray<
  | { readonly id: string; readonly en: string; readonly zh: string; readonly marker: string; readonly wrap: string }
  | { readonly id: "link"; readonly en: string; readonly zh: string; readonly marker: string }
> = [
  { id: "bold", en: "Bold", zh: "加粗", marker: "B", wrap: "**" },
  { id: "italic", en: "Italic", zh: "斜体", marker: "I", wrap: "*" },
  { id: "strike", en: "Strikethrough", zh: "删除线", marker: "S", wrap: "~~" },
  { id: "code", en: "Inline code", zh: "行内代码", marker: "</>", wrap: "`" },
  { id: "math", en: "Inline math", zh: "行内公式", marker: "√x", wrap: "$" },
  { id: "link", en: "Link", zh: "链接", marker: "↗" },
];

function hasSurroundingWrap(doc: Text, from: number, to: number, wrap: string): boolean {
  const len = wrap.length;
  if (from < len || to + len > doc.length) return false;
  if (doc.sliceString(from - len, from) !== wrap || doc.sliceString(to, to + len) !== wrap) return false;
  if (wrap === "*") {
    // Avoid mistaking bold `**` markers for italic `*` unless `***` is active.
    const leftDouble = from >= 2 && doc.sliceString(from - 2, from) === "**" &&
      (from < 3 || doc.sliceString(from - 3, from) !== "***");
    const rightDouble = to + 2 <= doc.length && doc.sliceString(to, to + 2) === "**" &&
      (to + 3 > doc.length || doc.sliceString(to, to + 3) !== "***");
    if (leftDouble && rightDouble) return false;
  }
  return true;
}

function toggleInlineFormat(view: EditorView, wrap: string): boolean {
  const { state } = view;
  if (state.readOnly || view.compositionStarted || state.selection.ranges.length !== 1) return false;
  const { from, to } = state.selection.main;
  const { doc } = state;
  if (doc.lineAt(from).number !== doc.lineAt(to).number) return false;

  if (hasSurroundingWrap(doc, from, to, wrap)) {
    const len = wrap.length;
    view.dispatch({
      changes: [{ from: from - len, to: from, insert: "" }, { from: to, to: to + len, insert: "" }],
      selection: { anchor: from - len, head: to - len },
      userEvent: "input",
    });
    return true;
  }

  if (from === to) {
    if (protectedText(doc, from, from)) return false;
    view.dispatch({
      changes: { from, to, insert: wrap + wrap },
      selection: { anchor: from + wrap.length },
      userEvent: "input",
    });
    return true;
  }

  if (protectedText(doc, from, to)) return false;
  const selected = state.sliceDoc(from, to);
  if (selected.length > wrap.length * 2 && selected.startsWith(wrap) && selected.endsWith(wrap) &&
      (wrap !== "*" || !selected.startsWith("**") || selected.startsWith("***"))) {
    const unwrapped = selected.slice(wrap.length, -wrap.length);
    view.dispatch({
      changes: { from, to, insert: unwrapped },
      selection: { anchor: from, head: from + unwrapped.length },
      userEvent: "input",
    });
    return true;
  }

  const insert = wrap + selected + wrap;
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + wrap.length, head: to + wrap.length },
    userEvent: "input",
  });
  return true;
}

function insertMarkdownLink(view: EditorView): boolean {
  const { state } = view;
  if (state.readOnly || view.compositionStarted || state.selection.ranges.length !== 1) return false;
  const { from, to } = state.selection.main;
  const { doc } = state;
  if (doc.lineAt(from).number !== doc.lineAt(to).number || protectedText(doc, from, to)) return false;
  const selected = state.sliceDoc(from, to);
  if (selected.includes("[") || selected.includes("]")) return false;
  if (from === to) {
    view.dispatch({
      changes: { from, to, insert: "[](url)" },
      selection: { anchor: from + 1 },
      userEvent: "input",
    });
    return true;
  }
  const insert = `[${selected}](url)`;
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + selected.length + 3, head: from + selected.length + 6 },
    userEvent: "input",
  });
  return true;
}

export interface AuthoringAiActions {
  ready(): boolean;
  run(mode: "polish" | "tighten" | "proofread" | "clarify", from: number, to: number): void;
  openEdit?(from: number, to: number): void;
}

export function notebookAuthoringControls(zh: boolean, options?: { ai?: AuthoringAiActions }) {
  const menuState = StateField.define<Menu | null>({
    create: () => null,
    update(previous, tr) {
      if (tr.effects.some(effect => effect.is(dismiss))) return null;
      const opened = tr.effects.find(effect => effect.is(openInsert));
      if (opened?.is(openInsert)) return opened.value;
      const effect = tr.effects.find(effect => effect.is(chooseIndex));
      if (effect?.is(chooseIndex) && previous) return { ...previous, selected: effect.value };
      if (tr.docChanged && tr.isUserEvent("input.type.compose")) return null;
      if (tr.docChanged && tr.isUserEvent("input")) return slashMenu(tr.state);
      if (tr.selection && previous?.after) return null;
      if (tr.docChanged || tr.selection) return previous && !tr.docChanged && slashMenu(tr.state)?.from === previous.from
        ? slashMenu(tr.state, previous.selected) : null;
      return previous;
    },
  });

  const { selectedBlock, extension: blockControls } = notebookBlockControls(zh, {
    openMenu: openBlockMenu,
    closeMenu: dismiss.of(true),
    opening: effect => effect.is(openInsert),
    isProtected: protectedText,
  });

  const tooltipState = StateField.define<Tooltip | null>({
    create: () => null,
    update(previous, tr) {
      if (tr.docChanged && tr.isUserEvent("input.type.compose")) return null;
      const menu = tr.state.field(menuState);
      if (menu) {
        if (menu === tr.startState.field(menuState)) return previous;
        return {
          pos: menu.to,
          create(view) {
            const doc = view.dom.ownerDocument;
            const dom = doc.createElement("div");
            dom.className = styles.menu;
            dom.setAttribute("aria-label", zh ? "插入内容" : "Insert content");
            dom.setAttribute("role", "group");
            const rows = doc.createElement("div");
            rows.className = styles.menuRows;
            let lastGroup = "";
            menu.choices.forEach((item, i) => {
              const group = item.id === "ai"
                ? (zh ? "AI 写作" : "AI writing")
                : ["code", "math", "mermaid"].includes(item.id)
                  ? (zh ? "代码与公式" : "Code & math") : (zh ? "基本区块" : "Basic blocks");
              if (lastGroup !== group) {
                const heading = doc.createElement("div");
                heading.className = styles.menuLabel;
                heading.textContent = group;
                rows.append(heading);
                lastGroup = group;
              }
              const button = doc.createElement("button");
              button.type = "button";
              button.dataset.selected = String(i === menu.selected);
              button.setAttribute("aria-label", zh ? item.zh : item.en);
              const icon = doc.createElement("span");
              icon.className = styles.marker;
              icon.textContent = item.marker;
              icon.setAttribute("aria-hidden", "true");
              button.append(icon, zh ? item.zh : item.en);
              const shortcut = ({ heading: "#", heading2: "##", heading3: "###", bullet: "-", number: "1.", todo: "- [ ]", quote: ">", divider: "***", table: "| |", code: "```", math: "$$", ai: "//ai" } as Record<string, string>)[item.id];
              if (shortcut) {
                const hint = doc.createElement("kbd");
                hint.textContent = shortcut;
                hint.setAttribute("aria-hidden", "true");
                button.append(hint);
              }
              button.onmousedown = event => event.preventDefault();
              button.onclick = () => {
                if (view.state.field(menuState) === menu) addBlock(view, item, menu);
              };
              rows.append(button);
            });
            const footer = doc.createElement("div");
            footer.className = styles.menuFooter;
            const close = doc.createElement("button");
            close.type = "button";
            close.textContent = zh ? "关闭菜单" : "Close menu";
            close.onmousedown = event => event.preventDefault();
            close.onclick = () => { view.dispatch({ effects: dismiss.of(true) }); view.focus(); };
            const esc = doc.createElement("kbd");
            esc.textContent = "Esc";
            close.append(esc);
            footer.append(close);
            dom.append(rows, footer);
            return { dom, mount() {
              const row = dom.querySelector<HTMLElement>('[data-selected="true"]');
              if (!row) return;
              const rowTop = row.offsetTop - rows.offsetTop;
              const rowBottom = rowTop + row.offsetHeight;
              if (rowTop < rows.scrollTop) rows.scrollTop = rowTop;
              else if (rowBottom > rows.scrollTop + rows.clientHeight) rows.scrollTop = rowBottom - rows.clientHeight;
            } };
          },
        };
      }
      if (tr.state.field(selectedBlock)) return null;
      if (getAiEditSession(tr.state)) return null;
      const forceRefresh = tr.effects.some(effect => effect.is(refreshAuthoringControls));
      if (!forceRefresh && !tr.docChanged && !tr.selection) return previous && !tr.startState.field(menuState) ? previous : null;
      const selection = tr.state.selection.main;
      const { from, to } = selection;
      if (from === to || tr.state.selection.ranges.length !== 1) return null;
      const selected = tr.state.sliceDoc(from, to);
      if (!selected.trim()) return null;
      const isSingleLine = tr.state.doc.lineAt(from).number === tr.state.doc.lineAt(to).number;
      const isProtected = protectedText(tr.state.doc, from, to);
      const applicable = isSingleLine && !isProtected && selected === selected.trim()
        ? formats.filter(item => "wrap" in item
          ? !selected.includes(item.wrap[0])
          : !selected.includes("[") && !selected.includes("]"))
        : [];
      const showAi = Boolean(options?.ai?.ready() && selected.trim().length >= 2);
      if (!applicable.length && !showAi) return null;
      const ai = options?.ai;
      return {
        pos: from, end: to, above: true,
        create(view) {
          const doc = view.dom.ownerDocument;
          const dom = doc.createElement("div");
          dom.className = showAi ? styles.selectionPopover : styles.formatBar;
          dom.setAttribute("role", "group");
          dom.setAttribute("aria-label", zh ? "文字格式" : "Text formatting");

          const stillValid = () => {
            const current = view.state.selection.main;
            return current.from === from && current.to === to && view.state.sliceDoc(from, to) === selected;
          };

          const formatRowItems = showAi && ai ? formats : applicable;
          if (formatRowItems.length) {
            const formatRow = showAi ? doc.createElement("div") : dom;
            if (showAi) formatRow.className = styles.popoverFormatRow;
            for (const item of formatRowItems) {
              const canApply = applicable.includes(item);
              const button = doc.createElement("button");
              button.type = "button";
              button.textContent = item.marker;
              button.title = zh ? item.zh : item.en;
              button.setAttribute("aria-label", button.title);
              if (!canApply) {
                button.disabled = true;
                button.setAttribute("aria-disabled", "true");
              }
              if (item.id === "bold") button.style.fontWeight = "700";
              if (item.id === "italic") button.style.fontStyle = "italic";
              if (item.id === "strike") button.style.textDecoration = "line-through";
              button.onmousedown = event => event.preventDefault();
              button.onclick = () => {
                if (!canApply || !stillValid()) return;
                if ("wrap" in item) toggleInlineFormat(view, item.wrap);
                else insertMarkdownLink(view);
                view.focus();
              };
              formatRow.append(button);
            }
            if (showAi) dom.append(formatRow);
          }

          if (showAi && ai) {
            const sepTop = doc.createElement("div");
            sepTop.className = styles.popoverDivider;
            sepTop.setAttribute("aria-hidden", "true");
            dom.append(sepTop);

            if (selected.trim().length >= 4) {
              const sectionLabel = doc.createElement("div");
              sectionLabel.className = styles.popoverLabel;
              sectionLabel.textContent = zh ? "技能" : "Skills";
              dom.append(sectionLabel);

              const skillList = doc.createElement("div");
              skillList.className = styles.popoverSkills;
              for (const [mode, label] of [
                ["polish", zh ? "提升写作" : "Polish"],
                ["proofread", zh ? "校对" : "Proofread"],
                ["tighten", zh ? "精简" : "Tighten"],
                ["clarify", zh ? "解释" : "Clarify"],
              ] as const) {
                const button = doc.createElement("button");
                button.type = "button";
                button.className = styles.popoverAction;
                button.textContent = label;
                button.setAttribute("aria-label", label);
                button.onmousedown = event => event.preventDefault();
                button.onclick = () => {
                  if (!stillValid()) return;
                  ai.run(mode, from, to);
                  view.focus();
                };
                skillList.append(button);
              }
              dom.append(skillList);

              const sep = doc.createElement("div");
              sep.className = styles.popoverDivider;
              sep.setAttribute("aria-hidden", "true");
              dom.append(sep);
            }

            if (ai.openEdit) {
              const editBtn = doc.createElement("button");
              editBtn.type = "button";
              editBtn.className = `${styles.popoverAction} ${styles.popoverAiTrigger}`;
              const iconWrap = doc.createElement("span");
              iconWrap.className = styles.popoverAiIcon;
              iconWrap.append(createAiWandIcon(doc, 15));
              const label = doc.createElement("span");
              label.textContent = zh ? "使用 AI 编辑" : "Edit with AI";
              editBtn.append(iconWrap, label);
              editBtn.setAttribute("aria-label", zh ? "使用 AI 编辑" : "Edit with AI");
              editBtn.onmousedown = event => event.preventDefault();
              editBtn.onclick = () => {
                if (!stillValid()) return;
                ai.openEdit?.(from, to);
              };
              dom.append(editBtn);
            }
          }
          return { dom };
        },
      };
    },
    provide: field => showTooltip.from(field),
  });

  function openBlockMenu(view: EditorView, from: number) {
    if (view.state.readOnly || view.compositionStarted) return false;
    const { doc } = view.state;
    const span = blockAt(doc, from);
    const line = doc.lineAt(from);
    if (span?.incomplete || (!span && (line.length || line.from < editorBlocks(doc).start || protectedText(doc, line.from, line.from + 1)))) return false;
    const pos = span?.to ?? line.from;
    view.dispatch({ effects: openInsert.of({ from: pos, to: pos, choices: inserts, selected: 0,
      after: true, prefix: span ? "\n\n" : "",
      suffix: span && pos < doc.length && !/^\n[ \t]*\n/.test(doc.sliceString(pos)) ? "\n" : "" }) });
    view.focus();
    return true;
  }

  function move(view: EditorView, by: number) {
    const menu = view.state.field(menuState);
    if (!menu || view.compositionStarted) return false;
    view.dispatch({ effects: chooseIndex.of((menu.selected + by + menu.choices.length) % menu.choices.length) });
    return true;
  }

  return [
    menuState, blockControls, tooltipState,
    placeholder(zh ? "开始写作，输入 / 插入区块…" : "Start writing, or type / to insert a block…"),
    EditorView.editorAttributes.of({ class: styles.authoring }),
    EditorView.contentAttributes.of({
      "aria-label": zh ? "笔记正文" : "Note content",
      "aria-keyshortcuts": "Alt+Shift+Enter Control+Shift+Enter Meta+Shift+Enter Alt+ArrowUp Alt+ArrowDown",
    }),
    Prec.highest(keymap.of([
      { key: "ArrowDown", run: view => move(view, 1) },
      { key: "ArrowUp", run: view => move(view, -1) },
      { key: "Mod-Shift-Enter", run: view => openBlockMenu(view, view.state.selection.main.head) },
      { key: "Mod-b", run: view => toggleInlineFormat(view, "**") },
      { key: "Mod-i", run: view => toggleInlineFormat(view, "*") },
      { key: "Mod-Shift-x", run: view => toggleInlineFormat(view, "~~") },
      { key: "Mod-`", run: view => toggleInlineFormat(view, "`") },
      { key: "Mod-k", run: view => insertMarkdownLink(view) },
      { key: "Escape", run(view) {
        if (view.compositionStarted) return false;
        if (!view.state.field(menuState)) return false;
        view.dispatch({ effects: dismiss.of(true) });
        return true;
      } },
      { key: "Enter", run(view) {
        const menu = view.state.field(menuState);
        if (!menu || view.compositionStarted) return false;
        addBlock(view, menu.choices[menu.selected], menu);
        return true;
      } },
    ])),
  ];
}
