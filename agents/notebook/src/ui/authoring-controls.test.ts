// @vitest-environment jsdom
import { history, undo } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { fireEvent, within } from "@testing-library/dom";
import { afterEach, describe, expect, it } from "vitest";
import { notebookAuthoringControls } from "./authoring-controls.js";

const mounted: EditorView[] = [];
function open(doc = "") {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const view = new EditorView({ parent, state: EditorState.create({ doc, extensions: [history(), notebookAuthoringControls(true)] }) });
  mounted.push(view);
  return view;
}
afterEach(() => {
  while (mounted.length) {
    const view = mounted.pop()!;
    const parent = view.dom.parentElement;
    view.destroy();
    parent?.remove();
  }
});

describe("Notebook writing controls", () => {
  it("inserts plain Markdown via the blank block slash menu and positions the cursor", () => {
    const view = open();
    view.dispatch({ changes: { from: 0, insert: "/math" }, selection: { anchor: 5 }, userEvent: "input.type" });
    expect(within(view.dom).getByRole("button", { name: "公式块" })).toBeTruthy();
    fireEvent.keyDown(view.contentDOM, { key: "Enter" });
    expect(view.state.doc.toString()).toBe("$$\n\n$$");
    expect(view.state.selection.main.head).toBe(3);
  });

  it("does not intercept a slash in a fence or an ordinary absolute path", () => {
    const view = open("```md\n\n```\n");
    const fenced = view.state.doc.line(2).from;
    view.dispatch({ changes: { from: fenced, insert: "/todo" }, selection: { anchor: fenced + 5 }, userEvent: "input.type" });
    expect(within(view.dom).queryByRole("group", { name: "插入内容" })).toBeNull();
    const end = view.state.doc.length;
    view.dispatch({ changes: { from: end, insert: "/tmp/report" }, selection: { anchor: end + 11 }, userEvent: "input.type" });
    expect(within(view.dom).queryByRole("group", { name: "插入内容" })).toBeNull();
  });

  it("leaves IME composition alone", () => {
    const view = open();
    view.dispatch({ changes: { from: 0, insert: "/公式" }, selection: { anchor: 3 }, userEvent: "input.type.compose" });
    expect(within(view.dom).queryByRole("group", { name: "插入内容" })).toBeNull();
    expect(view.state.doc.toString()).toBe("/公式");
  });

  it("opens the block menu without inserting text until confirmed", () => {
    const view = open("第一段\n\n第二段");
    const add = view.dom.querySelector<HTMLButtonElement>('[data-notebook-block="0"] button')!;
    fireEvent.click(add);
    expect(within(view.dom).getByRole("group", { name: "插入内容" })).toBeTruthy();
    expect(view.state.doc.toString()).toBe("第一段\n\n第二段");
    fireEvent.keyDown(view.contentDOM, { key: "Escape" });
    expect(within(view.dom).queryByRole("group", { name: "插入内容" })).toBeNull();
    fireEvent.click(add);
    fireEvent.click(within(view.dom).getByRole("button", { name: "二级标题" }));
    expect(view.state.doc.toString()).toBe("第一段\n\n## \n\n第二段");
    expect(view.state.doc.lineAt(view.state.selection.main.head).text).toBe("## ");
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("第一段\n\n第二段");
  });

  it("selects a wrapped logical block and moves it with one undoable transaction", () => {
    const source = "第一行\n仍是一段\n\n## 标题\n\n末尾";
    const view = open(source);
    const grip = view.dom.querySelector<HTMLButtonElement>('[data-notebook-block="0"] [draggable=true]')!;
    fireEvent.click(grip);
    const { from, to } = view.state.selection.main;
    expect(view.state.sliceDoc(from, to)).toBe("第一行\n仍是一段");
    expect(view.dom.querySelectorAll('.cm-line[class*="blockSelected"]')).toHaveLength(2);
    expect(within(view.dom).queryByRole("group", { name: "文字格式" })).toBeNull();
    fireEvent.keyDown(view.contentDOM, { key: "ArrowDown", altKey: true });
    expect(view.state.doc.toString()).toBe("## 标题\n\n第一行\n仍是一段\n\n末尾");
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(source);
  });

  it("inserts a native Markdown table through the same typed slash catalogue", () => {
    const view = open();
    view.dispatch({ changes: { from: 0, insert: "/表格" }, selection: { anchor: 3 }, userEvent: "input.type" });
    fireEvent.keyDown(view.contentDOM, { key: "Enter" });
    expect(view.state.doc.toString()).toBe("|   |   |\n| --- | --- |\n|   |   |");
    expect(view.state.selection.main.head).toBe(2);
  });

  it("can select a complete block and exit that selection with keyboard alone", () => {
    const view = open("第一行\n仍是一段\n\n第二段");
    view.dispatch({ selection: { anchor: 4 } });
    fireEvent.keyDown(view.contentDOM, { key: "Enter", altKey: true, shiftKey: true });
    expect(view.state.selection.main).toMatchObject({ from: 0, to: 8 });
    fireEvent.keyDown(view.contentDOM, { key: "Escape" });
    expect(view.state.selection.main.empty).toBe(true);
    expect(view.dom.querySelector('.cm-line[class*="blockSelected"]')).toBeNull();
  });

  it("formats only the selected text and does not offer to rewrap code syntax", () => {
    const view = open("降水和 Linux");
    view.dispatch({ selection: { anchor: 4, head: 9 } });
    fireEvent.click(within(view.dom).getByRole("button", { name: "行内代码" }));
    expect(view.state.doc.toString()).toBe("降水和 `Linux`");
    view.dispatch({ selection: { anchor: 5, head: 10 } });
    expect(within(view.dom).queryByRole("group", { name: "文字格式" })).toBeNull();
  });

  it("toggles bold, italic, strikethrough, and link with keyboard shortcuts and unwraps cleanly", () => {
    const view = open("hello world");
    view.dispatch({ selection: { anchor: 0, head: 5 } });
    fireEvent.keyDown(view.contentDOM, { key: "b", ctrlKey: true });
    expect(view.state.doc.toString()).toBe("**hello** world");
    fireEvent.keyDown(view.contentDOM, { key: "b", ctrlKey: true });
    expect(view.state.doc.toString()).toBe("hello world");

    fireEvent.keyDown(view.contentDOM, { key: "i", ctrlKey: true });
    expect(view.state.doc.toString()).toBe("*hello* world");
    fireEvent.keyDown(view.contentDOM, { key: "i", ctrlKey: true });
    expect(view.state.doc.toString()).toBe("hello world");

    fireEvent.keyDown(view.contentDOM, { key: "x", ctrlKey: true, shiftKey: true });
    expect(view.state.doc.toString()).toBe("~~hello~~ world");
    fireEvent.keyDown(view.contentDOM, { key: "x", ctrlKey: true, shiftKey: true });
    expect(view.state.doc.toString()).toBe("hello world");

    fireEvent.keyDown(view.contentDOM, { key: "k", ctrlKey: true });
    expect(view.state.doc.toString()).toBe("[hello](url) world");
    expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe("url");
  });

  it("matches slash menu items by keyword aliases and hides empty format bars", () => {
    const view = open();
    view.dispatch({ changes: { from: 0, insert: "/h2" }, selection: { anchor: 3 }, userEvent: "input.type" });
    expect(within(view.dom).getByRole("button", { name: "二级标题" })).toBeTruthy();

    view.dispatch({ changes: { from: 0, to: 3, insert: "/task" }, selection: { anchor: 5 }, userEvent: "input.type" });
    expect(within(view.dom).getByRole("button", { name: "待办清单" })).toBeTruthy();

    view.dispatch({ changes: { from: 0, to: 5, insert: "*~`$[" }, selection: { anchor: 0, head: 5 } });
    expect(within(view.dom).queryByRole("group", { name: "文字格式" })).toBeNull();
  });
});
