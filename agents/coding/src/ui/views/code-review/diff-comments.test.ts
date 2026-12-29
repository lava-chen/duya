import { describe, expect, it } from "vitest";
import {
  clampFocusLineToCommentable,
  formatDiffCommentsForAgent,
  orderLineRange,
  readDiffComments,
  remapDiffCommentsThroughPatchChange,
  writeDiffComments,
  type DiffReviewComment,
} from "./diff-comments";

function makeComment(overrides: Partial<DiffReviewComment> = {}): DiffReviewComment {
  return {
    id: "c1",
    filePath: "src/app.ts",
    side: "next",
    startLine: 10,
    endLine: 10,
    body: "Check edge case",
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  };
}

describe("orderLineRange", () => {
  it("orders ascending, descending, and equal line pairs", () => {
    expect(orderLineRange(3, 7)).toEqual({ startLine: 3, endLine: 7 });
    expect(orderLineRange(7, 3)).toEqual({ startLine: 3, endLine: 7 });
    expect(orderLineRange(5, 5)).toEqual({ startLine: 5, endLine: 5 });
  });
});

describe("clampFocusLineToCommentable", () => {
  it("walks toward focus and stops before uncommentable gaps", () => {
    const lines = new Set([5, 6, 7, 10, 11]);
    expect(clampFocusLineToCommentable(5, 7, lines)).toBe(7);
    expect(clampFocusLineToCommentable(5, 11, lines)).toBe(7);
    expect(clampFocusLineToCommentable(11, 6, lines)).toBe(10);
    expect(clampFocusLineToCommentable(10, 10, lines)).toBe(10);
  });
});

describe("remapDiffCommentsThroughPatchChange", () => {
  it("shifts comments down when lines are inserted above", () => {
    const comments = [makeComment({ startLine: 3, endLine: 4 })];
    const oldLines = ["a", "b", "c", "d"];
    const newLines = ["a", "x1", "x2", "b", "c", "d"];
    const remapped = remapDiffCommentsThroughPatchChange(
      comments,
      "src/app.ts",
      { next: oldLines, old: [] },
      { next: newLines, old: [] },
    );
    expect(remapped[0]).toMatchObject({ startLine: 5, endLine: 6 });
  });

  it("shifts comments up when lines are deleted above", () => {
    const comments = [makeComment({ startLine: 4, endLine: 5 })];
    const oldLines = ["a", "b", "c", "d", "e"];
    const newLines = ["a", "d", "e"];
    const remapped = remapDiffCommentsThroughPatchChange(
      comments,
      "src/app.ts",
      { next: oldLines, old: [] },
      { next: newLines, old: [] },
    );
    expect(remapped[0]).toMatchObject({ startLine: 2, endLine: 3 });
  });

  it("clamps comments inside an edited region and leaves other files untouched", () => {
    const comments = [
      makeComment({ id: "c1", filePath: "src/app.ts", startLine: 2, endLine: 5 }),
      makeComment({ id: "c2", filePath: "other.ts", startLine: 2, endLine: 5 }),
    ];
    const remapped = remapDiffCommentsThroughPatchChange(
      comments,
      "src/app.ts",
      { next: ["a", "b", "c", "d", "e"], old: [] },
      { next: ["a", "z"], old: [] },
    );
    expect(remapped[0]).toMatchObject({ startLine: 2, endLine: 2 });
    expect(remapped[1]).toBe(comments[1]);
  });

  it("keeps comments unchanged when a side has no lines", () => {
    const comments = [makeComment({ startLine: 3, endLine: 3 })];
    const remapped = remapDiffCommentsThroughPatchChange(
      comments,
      "src/app.ts",
      { next: [], old: [] },
      { next: ["a"], old: [] },
    );
    expect(remapped[0]).toBe(comments[0]);
  });
});

describe("formatDiffCommentsForAgent", () => {
  it("sorts comments and formats ranges, removed side, and truncated excerpts", () => {
    const output = formatDiffCommentsForAgent(
      [
        makeComment({
          id: "c2",
          filePath: "b.ts",
          side: "old",
          startLine: 8,
          endLine: 8,
          body: "Keep old guard",
          createdAt: 200,
        }),
        makeComment({
          id: "c1",
          filePath: "a.ts",
          side: "next",
          startLine: 2,
          endLine: 5,
          body: "Extract helper",
          excerpt: "line1\nline2\nline3\nline4",
          createdAt: 100,
        }),
      ],
      "en",
    );
    expect(output).toContain("Please address the following code review comments:");
    expect(output.indexOf("File: a.ts")).toBeLessThan(output.indexOf("File: b.ts"));
    expect(output).toContain("Lines: 2-5");
    expect(output).toContain("Excerpt:\n> line1\n> line2\n> line3");
    expect(output).not.toContain("> line4");
    expect(output).toContain("Line: 8 (removed)");
    expect(output).toContain("Comment: Keep old guard");
  });

  it("localizes intro for zh locale", () => {
    const output = formatDiffCommentsForAgent([makeComment()], "zh-CN");
    expect(output).toContain("请根据以下改动审查批注进行修改：");
  });
});

describe("storage helpers", () => {
  function createMemoryStorage(initial?: Record<string, string>) {
    const data = new Map<string, string>(Object.entries(initial ?? {}));
    return {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        data.set(key, value);
      },
      data,
    };
  }

  it("round-trips valid comments", () => {
    const storage = createMemoryStorage();
    const comments = [makeComment({ excerpt: "const x = 1;", sentAt: 250 })];
    writeDiffComments("actor-1", "/repo", comments, storage);
    expect(readDiffComments("actor-1", "/repo", storage)).toEqual(comments);
    expect(readDiffComments("actor-2", "/repo", storage)).toEqual([]);
  });

  it("handles corrupted JSON, non-arrays, and malformed entries", () => {
    const badJson = createMemoryStorage({ "duya.coding.reviewComments.v1:a:/r": "{broken" });
    expect(readDiffComments("a", "/r", badJson)).toEqual([]);

    const nonArray = createMemoryStorage({ "duya.coding.reviewComments.v1:a:/r": '{"id":"1"}' });
    expect(readDiffComments("a", "/r", nonArray)).toEqual([]);

    const valid = makeComment({ id: "ok" });
    const mixed = createMemoryStorage({
      "duya.coding.reviewComments.v1:a:/r": JSON.stringify([
        valid,
        null,
        { ...valid, id: "" },
        { ...valid, side: "middle" },
        { ...valid, startLine: 5, endLine: 3 },
        { ...valid, body: "   " },
        { ...valid, sentAt: "bad" },
      ]),
    });
    expect(readDiffComments("a", "/r", mixed)).toEqual([valid]);
  });

  it("swallows storage errors safely", () => {
    const throwing = {
      getItem: () => { throw new Error("denied"); },
      setItem: () => { throw new Error("quota"); },
    };
    expect(readDiffComments("a", "/r", throwing)).toEqual([]);
    expect(() => writeDiffComments("a", "/r", [makeComment()], throwing)).not.toThrow();
    expect(readDiffComments("a", "/r", undefined)).toEqual([]);
  });
});
