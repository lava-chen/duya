import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { moveReviewCheckpoints, reviewChange } from "./review-checkpoint.js";

describe("review checkpoint diff", () => {
  it("captures insertions, replacements, and deletions in multi-line blocks", () => {
    expect(reviewChange("one\ntwo", "one\ntwo!")).toEqual({ from: 7, removed: "", inserted: "!" });
    expect(reviewChange("one\ntwo", "one\nsix")).toEqual({ from: 4, removed: "two", inserted: "six" });
    expect(reviewChange("one\ntwo", "one\n")).toEqual({ from: 4, removed: "two", inserted: "" });
    expect(reviewChange("same", "same")).toEqual({ from: 4, removed: "", inserted: "" });
  });
});

it("moves the old checkpoint with its paragraph when lines are inserted above", () => {
  const state = EditorState.create({doc: "First.\n\nTarget."});
  const edit = state.update({changes: {from: 0, insert: "New.\n\n"}});
  const tracked = moveReviewCheckpoints(state.doc, edit.state, edit.changes, new Map([[8, "Target."]]), true);
  expect(tracked.get(14)).toBe("Target.");
  expect(tracked.get(0)).toBe("");
});

it("seeds an existing paragraph before its first edit, instead of treating the entire paragraph as new", () => {
  const state = EditorState.create({doc: "Existing. Changing here"});
  const edit = state.update({changes: {from: state.doc.length, insert: "。"}});
  const tracked = moveReviewCheckpoints(state.doc, edit.state, edit.changes, new Map(), true);
  expect(tracked.get(0)).toBe(state.doc.toString());
  expect(reviewChange(tracked.get(0)!, edit.newDoc.toString()).inserted).toBe("。");
});
