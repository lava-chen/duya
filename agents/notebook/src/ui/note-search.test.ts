// @vitest-environment jsdom
import { history, undo } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { findMatches, noteSearchField, replaceAllMatches, replaceCurrentMatch, setNoteSearch } from "./note-search.js";

const mounted: EditorView[] = [];
function open(doc: string) {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const view = new EditorView({
    parent,
    state: EditorState.create({ doc, extensions: [history(), noteSearchField] }),
  });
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

describe("note-search", () => {
  it("finds case-sensitive and case-insensitive literal matches including regex metacharacters", () => {
    const view = open("Alpha x^2 and alpha x^2");
    expect(findMatches(view.state.doc, "", false)).toEqual([]);
    expect(findMatches(view.state.doc, "alpha", false)).toEqual([
      { from: 0, to: 5 },
      { from: 14, to: 19 },
    ]);
    expect(findMatches(view.state.doc, "alpha", true)).toEqual([{ from: 14, to: 19 }]);
    expect(findMatches(view.state.doc, "x^2", true)).toEqual([
      { from: 6, to: 9 },
      { from: 20, to: 23 },
    ]);
  });

  it("highlights active search match and replaces single or all matches atomically", () => {
    const view = open("foo bar foo baz foo");
    view.dispatch({ effects: setNoteSearch.of({ query: "foo", caseSensitive: true, activeIndex: 1 }) });
    expect(view.dom.querySelectorAll(".cm-search-match")).toHaveLength(3);
    expect(view.dom.querySelectorAll(".cm-search-match-active")).toHaveLength(1);

    const matches = findMatches(view.state.doc, "foo", true);
    expect(replaceCurrentMatch(view, matches[1], "qux")).toBe(true);
    expect(view.state.doc.toString()).toBe("foo bar qux baz foo");
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("foo bar foo baz foo");

    expect(replaceAllMatches(view, findMatches(view.state.doc, "foo", true), "zed")).toBe(3);
    expect(view.state.doc.toString()).toBe("zed bar zed baz zed");
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("foo bar foo baz foo");
  });
});
