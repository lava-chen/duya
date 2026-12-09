// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { createHotColdZonePlugin } from "./cm-live-preview.js";

describe("natural sentence live preview trigger", () => {
  afterEach(() => vi.useRealTimers());

  it("settles after sentence punctuation with debounce; later typing cancels it", () => {
    vi.useFakeTimers();
    const onBlockSettled = vi.fn();
    const plugin = createHotColdZonePlugin({
      onRevisionChange: vi.fn(), onBlockSettled, onDocIdle: vi.fn(), onCursorEnterBlock: vi.fn(),
    });
    const parent = document.createElement("div");
    const view = new EditorView({ parent, state: EditorState.create({ doc: "" , extensions: [plugin] }) });
    view.dispatch({ changes: { from: 0, insert: "Done." }, selection: { anchor: 5 } });
    vi.advanceTimersByTime(400);
    view.dispatch({ changes: { from: 5, insert: " next" }, selection: { anchor: 10 } });
    vi.advanceTimersByTime(700);
    expect(onBlockSettled).not.toHaveBeenCalled();
    view.dispatch({ changes: { from: 10, insert: "." }, selection: { anchor: 11 } });
    vi.advanceTimersByTime(700);
    expect(onBlockSettled).toHaveBeenCalledTimes(1);
    expect(onBlockSettled.mock.calls[0][0].targetText).toBe("Done. next.");
    view.destroy();
  });
  it("reviews a Chinese sentence after its closing quote rather than losing the punctuation trigger", () => {
    vi.useFakeTimers();
    const onBlockSettled = vi.fn();
    const plugin = createHotColdZonePlugin({
      onRevisionChange: vi.fn(), onBlockSettled, onDocIdle: vi.fn(), onCursorEnterBlock: vi.fn(),
    });
    const view = new EditorView({ parent: document.createElement("div"),
      state: EditorState.create({ doc: "他说：“继续写", extensions: [plugin] }) });
    const from = view.state.doc.length;
    view.dispatch({ changes: { from, insert: "。" }, selection: { anchor: from + 1 } });
    vi.advanceTimersByTime(300);
    view.dispatch({ changes: { from: from + 1, insert: "”" }, selection: { anchor: from + 2 } });
    vi.advanceTimersByTime(700);
    expect(onBlockSettled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ targetText: "他说：“继续写。”" }));
    view.destroy();
  });

});
