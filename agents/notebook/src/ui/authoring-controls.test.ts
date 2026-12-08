// @vitest-environment jsdom
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { fireEvent, within } from "@testing-library/dom";
import { afterEach, describe, expect, it } from "vitest";
import { notebookAuthoringControls } from "./authoring-controls.js";

const mounted: EditorView[] = [];
function open(doc = "") {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const view = new EditorView({ parent, state: EditorState.create({ doc, extensions: [notebookAuthoringControls(true)] }) });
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

  it("opens the block menu from the gutter and Escape leaves literal text untouched", () => {
    const view = open("\n");
    const add = view.dom.querySelectorAll<HTMLButtonElement>(".cm-gutterElement > button");
    expect(add).toHaveLength(3); // one hidden CodeMirror spacer, then two live controls
    fireEvent.click(add[1]);
    expect(within(view.dom).getByRole("group", { name: "插入内容" })).toBeTruthy();
    fireEvent.keyDown(view.contentDOM, { key: "Escape" });
    expect(within(view.dom).queryByRole("group", { name: "插入内容" })).toBeNull();
    expect(view.state.doc.toString()).toBe("/\n");
  });

  it("formats only the selected text and does not offer to rewrap code syntax", () => {
    const view = open("降水和 Linux");
    view.dispatch({ selection: { anchor: 4, head: 9 } });
    fireEvent.click(within(view.dom).getByRole("button", { name: "行内代码" }));
    expect(view.state.doc.toString()).toBe("降水和 `Linux`");
    view.dispatch({ selection: { anchor: 5, head: 10 } });
    expect(within(view.dom).queryByRole("group", { name: "文字格式" })).toBeNull();
  });
});
