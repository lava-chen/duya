import { describe, expect, it, vi } from "vitest";
import {
  AltOverlaySurface, EditorBuffer, FocusStack, InlineSurface, InputParser, RenderScheduler,
  composeGrid, diffGrid, wrapText, type StyledLine,
} from "../src/index.js";

const line = (text: string, id?: string): StyledLine => ({ spans: [{ text }], hit: id ? { id } : undefined });

describe("terminal input", () => {
  it("decodes split CSI sequences, wide SGR coordinates, and pasted newlines as a single event", () => {
    const input = new InputParser();
    expect(input.feed("\x1b[13;")).toEqual([]);
    expect(input.feed("2u\x1b[<0;300;17M\x1b[<65;300;17M\x1b[6;1R")).toMatchObject([
      { type: "key", name: "return", shift: true },
      { type: "mouse", action: "press", col: 299, row: 16 },
      { type: "mouse", action: "wheel", button: 1, col: 299 },
      { type: "cursor", col: 0, row: 5 },
    ]);
    expect(input.feed("\x1b[200~第一行\r")).toEqual([]);
    expect(input.feed("\n👩‍💻\x1b[20")).toEqual([]);
    expect(input.feed("1~\r")).toMatchObject([
      { type: "paste", text: "第一行\n👩‍💻" },
      { type: "key", name: "return" },
    ]);
    expect(input.feed("\x1b")).toEqual([]);
    expect(input.flushEscape()).toMatchObject({ name: "escape" });
  });
});

describe("terminal rendering", () => {
  it("wraps by grapheme and clears both cells when replacing a wide glyph", () => {
    expect(wrapText("中é👩‍💻x", 3)).toEqual(["中é", "👩‍💻x"]);
    const before = composeGrid(4, [line("中x", "root")], {});
    const after = composeGrid(4, [line("ax", "root")], {});
    expect(before.hits[0][1]?.meta.id).toBe("root");
    expect(diffGrid(before, after)).toEqual([{ row: 0, col: 0, text: "\x1b[0max \x1b[0m" }]);
  });

  it("occludes blocked hits and strips an overlay edge that splits a wide glyph", () => {
    const grid = composeGrid(5, [line("ab中d", "base")], {}, [
      { col: 3, row: 0, width: 2, lines: [{ spans: [{ text: "x", hit: { id: "button" } }] }] },
    ]);
    expect(grid.cells[0].map((cell) => cell.grapheme).join("")).toBe("ab x ");
    expect(grid.hits[0].map((hit) => hit?.meta.id)).toEqual(["base", "base", undefined, "button", undefined]);
    expect(composeGrid(7, [line("\x1b[2J")], {}).cells[0][0].grapheme).toBe("�");
  });

  it("commits completed rows once, diffs active output, and waits for a fresh origin", () => {
    let bytes = "";
    const surface = new InlineSurface((text) => { bytes += text; });
    surface.start();
    const frame = { width: 12, height: 8, theme: {}, lines: [line("live", "stream"), line("input", "editor")] };
    surface.render(frame, [line("finished")]);
    expect(bytes).toContain("finished\x1b[0m\r\n");
    expect(bytes).toContain("\x1b[?2026h");
    expect(bytes).not.toContain("\x1b[?1049h");
    expect(surface.hit(5, 1)).toBeUndefined();
    surface.setCursor(4, 0);
    expect(surface.hit(5, 1)?.meta.id).toBe("editor");
    bytes = "";
    surface.render(frame);
    expect(bytes).toBe("");
    surface.render({ ...frame, lines: [line("liva"), frame.lines[1]] });
    expect(bytes).toBe("\x1b[?2026h\r\x1b[3C\x1b[0ma\x1b[0m\r\x1b[?2026l");
    surface.render({ ...frame, width: 10 });
    surface.render({ ...frame, width: 9 });
    surface.setCursor(1, 0);
    expect(surface.hit(2, 1)).toBeUndefined();
    surface.setCursor(3, 0);
    expect(surface.hit(4, 1)?.meta.id).toBe("editor");
  });

  it("restores alternate screen and keeps a modal focus scope from falling through", () => {
    const write = vi.fn();
    const base = vi.fn(() => true);
    const modal = vi.fn(() => false);
    const focus = new FocusStack(base);
    const pop = focus.push(modal);
    const overlay = new AltOverlaySurface(write);
    overlay.render({ width: 10, height: 3, theme: {}, lines: [line("dialog", "modal")] });
    const event = { type: "key", sequence: "", name: "escape" } as const;
    expect(focus.dispatch(event, overlay.hit(0, 0))).toBe(false);
    expect(base).not.toHaveBeenCalled();
    overlay.close();
    expect(write.mock.calls[0][0]).toContain("\x1b[?1049h");
    expect(write).toHaveBeenLastCalledWith("\x1b[?1049l");
    pop();
    expect(focus.dispatch(event)).toBe(true);
  });

  it("coalesces state changes into one frame", () => {
    vi.useFakeTimers();
    try {
      const render = vi.fn();
      const scheduler = new RenderScheduler(render);
      scheduler.schedule();
      scheduler.schedule();
      vi.advanceTimersByTime(16);
      expect(render).toHaveBeenCalledOnce();
      scheduler.schedule();
      scheduler.cancel();
      vi.advanceTimersByTime(16);
      expect(render).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});

it("edits pasted CJK and emoji by grapheme across wrapped rows", () => {
  const editor = new EditorBuffer();
  editor.insert("中👩‍💻\né");
  expect(editor.rows(3).map((row) => row.glyphs.map(({ text }) => text).join(""))).toEqual(["中", "👩‍💻", "é"]);
  editor.remove(-1);
  expect(editor.text).toBe("中👩‍💻\n");
  editor.move(-1);
  editor.remove(-1);
  expect(editor.text).toBe("中\n");
});
