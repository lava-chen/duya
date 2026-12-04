import { expect, it } from "vitest";
import { changedSpan, pairLines, parsePatch } from "./patch";

it("numbers old and new lines and aligns change runs without fabricating missing lines", () => {
  const hunks = parsePatch("diff --git a/file b/file\n@@ -9,3 +13,2 @@\n context\n-old\n-extra\n+new\n");
  expect(hunks[0]?.lines).toEqual([
    { type: "context", old: 9, next: 13, content: "context" },
    { type: "remove", old: 10, content: "old" },
    { type: "remove", old: 11, content: "extra" },
    { type: "add", next: 14, content: "new" },
  ]);
  expect(pairLines(hunks[0]!.lines).map(pair => [pair.old?.old, pair.next?.next])).toEqual([[9, 13], [10, 14], [11, undefined]]);
  expect(changedSpan("const a = 10;", "const a = 20;")).toEqual(["const a = ", "1", "0;"]);
});
