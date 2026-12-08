/** @vitest-environment jsdom */
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { expect, it } from "vitest";
import { addShimmerEffect, correctionHistoryField, removeShimmerEffect, revertCorrection, shimmerField } from "./cm-live-preview.js";

it("keeps exact mapped corrections after their highlights expire and drops edited spans", () => {
  const view = new EditorView({ state: EditorState.create({
    doc: "A new word and new phrase",
    extensions: [shimmerField, correctionHistoryField],
  }) });
  try {
    view.dispatch({ effects: addShimmerEffect.of([
      { id: "first", patchId: "batch", blockId: "line-1", from: 2, to: 5, originalText: "old", replacementText: "new" },
      { id: "second", patchId: "batch", blockId: "line-1", from: 15, to: 18, originalText: "old", replacementText: "new" },
    ]) });
    view.dispatch({ effects: removeShimmerEffect.of("batch") });
    expect(view.state.field(shimmerField).size).toBe(0);
    expect(view.state.field(correctionHistoryField).map(item => item.id)).toEqual(["first", "second"]);
    view.dispatch({ changes: { from: 0, insert: "Heading\n" } });
    expect(view.state.field(correctionHistoryField)[0].from).toBe(10);
    view.dispatch({ changes: { from: 23, to: 24, insert: "f" } });
    expect(revertCorrection(view, "second")).toBeUndefined();
    expect(revertCorrection(view, "first")?.replacementText).toBe("new");
    expect(view.state.doc.toString()).toBe("Heading\nA old word and few phrase");
    expect(view.state.field(correctionHistoryField)).toEqual([]);
  } finally { view.destroy(); }
});
