import { Prec, StateEffect, StateField, type EditorState, type Text } from "@codemirror/state";
import { EditorView, keymap, showTooltip, type Tooltip } from "@codemirror/view";
import { findMarkdownProtectedRanges, type TextSpan } from "../engine/doc-state-mirror.js";
import { blockAt, editorBlocks } from "./editor-blocks.js";
import { notebookBlockControls } from "./block-gutter.js";
import styles from "./authoring-controls.module.css";

const ranges = new WeakMap<Text, readonly TextSpan[]>();
function protectedText(doc: Text, from: number, to: number) {
  // Do not add context controls on exceptionally large notes.
  if (doc.length > 120_000) return true;
  let spans = ranges.get(doc);
  if (!spans) { spans = findMarkdownProtectedRanges(doc.toString(), { includePlainLiterals: false }); ranges.set(doc, spans); }
  return spans.some(span => span.from < to && span.to > from);
}

const inserts = [
  { id: "text", en: "Text", zh: "正文", marker: "Aa", insert: "" },
  { id: "heading", en: "Heading", zh: "标题", marker: "H1", insert: "# " },
  { id: "heading2", en: "Heading 2", zh: "二级标题", marker: "H2", insert: "## " },
  { id: "heading3", en: "Heading 3", zh: "三级标题", marker: "H3", insert: "### " },
  { id: "bullet", en: "Bulleted list", zh: "无序列表", marker: "•", insert: "- " },
  { id: "number", en: "Numbered list", zh: "编号列表", marker: "1.", insert: "1. " },
  { id: "todo", en: "To-do list", zh: "待办清单", marker: "☐", insert: "- [ ] " },
  { id: "quote", en: "Quote", zh: "引用", marker: "❝", insert: "> " },
  { id: "divider", en: "Divider", zh: "分隔线", marker: "—", insert: "***" },
  { id: "table", en: "Table", zh: "表格", marker: "▦", insert: "|   |   |\n| --- | --- |\n|   |   |", cursor: 2 },
  { id: "code", en: "Code block", zh: "代码块", marker: "</>", insert: "```\n\n```", cursor: 4 },
  { id: "math", en: "Math block", zh: "公式块", marker: "∑", insert: "$$\n\n$$", cursor: 3 },
  { id: "mermaid", en: "Mermaid diagram", zh: "Mermaid 图", marker: "◇", insert: "```mermaid\nflowchart TD\n\n```", cursor: 24 },
] as const;

type Insert = typeof inserts[number];
type Menu = { from: number; to: number; choices: readonly Insert[]; selected: number; after?: boolean; prefix?: string; suffix?: string };
const openInsert = StateEffect.define<Menu>();
const dismiss = StateEffect.define<true>();
const chooseIndex = StateEffect.define<number>();

function slashMenu(state: EditorState, selected = 0): Menu | null {
  const cursor = state.selection.main;
  if (!cursor.empty || state.selection.ranges.length !== 1) return null;
  const line = state.doc.lineAt(cursor.head);
  if (cursor.head !== line.to) return null;
  const match = /^\/([\p{L}\p{N}-]{0,24})$/u.exec(line.text);
  if (!match || protectedText(state.doc, line.from, line.to)) return null;
  const query = match[1].toLowerCase();
  const choices = inserts.filter(item => [item.id, item.en, item.zh].some(text => text.toLowerCase().includes(query)));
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

const formats = [
  { en: "Bold", zh: "加粗", marker: "B", wrap: "**" },
  { en: "Italic", zh: "斜体", marker: "I", wrap: "*" },
  { en: "Inline code", zh: "行内代码", marker: "</>", wrap: "`" },
  { en: "Inline math", zh: "行内公式", marker: "ƒ", wrap: "$" },
] as const;

export function notebookAuthoringControls(zh: boolean) {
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
              const group = ["code", "math", "mermaid"].includes(item.id)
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
              const shortcut = ({ heading: "#", heading2: "##", heading3: "###", bullet: "-", number: "1.", todo: "- [ ]", quote: ">", divider: "***", table: "| |", code: "```", math: "$$" } as Record<string, string>)[item.id];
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
              if (row) rows.scrollTop = Math.max(0, row.offsetTop - rows.offsetTop + row.offsetHeight - rows.clientHeight);
            } };
          },
        };
      }
      if (tr.state.field(selectedBlock)) return null;
      if (!tr.docChanged && !tr.selection) return previous && !tr.startState.field(menuState) ? previous : null;
      const selection = tr.state.selection.main;
      const { from, to } = selection;
      if (from === to || tr.state.selection.ranges.length !== 1 ||
          tr.state.doc.lineAt(from).number !== tr.state.doc.lineAt(to).number ||
          protectedText(tr.state.doc, from, to)) return null;
      const selected = tr.state.sliceDoc(from, to);
      if (!selected || selected !== selected.trim()) return null;
      return {
        pos: from, end: to, above: true,
        create(view) {
          const dom = view.dom.ownerDocument.createElement("div");
          dom.className = styles.formatBar;
          dom.setAttribute("role", "group");
          dom.setAttribute("aria-label", zh ? "文字格式" : "Text formatting");
          for (const item of formats) {
            if (selected.includes(item.wrap[0])) continue;
            const button = view.dom.ownerDocument.createElement("button");
            button.type = "button";
            button.textContent = item.marker;
            button.title = zh ? item.zh : item.en;
            button.setAttribute("aria-label", button.title);
            button.onmousedown = event => event.preventDefault();
            button.onclick = () => {
              const current = view.state.selection.main;
              if (current.from !== from || current.to !== to || view.state.sliceDoc(from, to) !== selected) return;
              const insert = item.wrap + selected + item.wrap;
              view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length }, userEvent: "input" });
              view.focus();
            };
            dom.append(button);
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
    EditorView.editorAttributes.of({ class: styles.authoring }),
    EditorView.contentAttributes.of({
      "aria-label": zh ? "笔记正文" : "Note content",
      "aria-keyshortcuts": "Alt+Shift+Enter Control+Shift+Enter Meta+Shift+Enter Alt+ArrowUp Alt+ArrowDown",
    }),
    Prec.highest(keymap.of([
      { key: "ArrowDown", run: view => move(view, 1) },
      { key: "ArrowUp", run: view => move(view, -1) },
      { key: "Mod-Shift-Enter", run: view => openBlockMenu(view, view.state.selection.main.head) },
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
