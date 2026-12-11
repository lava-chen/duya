import { Text } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { blockAt, editorBlocks, reorderBlock } from "./editor-blocks.js";

const docOf = (input: string) => Text.of(input.split("\n"));
const source = [
  "---", "title: Hi", "---", "", "paragraph", "wrapped", "", "- list", "  - nested", "",
  "```js", "const n = 1", "", "console.log(n)", "```", "", "| x |", "| --- |", "| 1 |", "",
  "$$", "x + y", "", "z", "$$", "", "last"
].join("\n");

describe("Notebook logical Markdown blocks", () => {
  it("keeps YAML out of the controls and recognizes each complete top-level structure", () => {
    const doc = docOf(source);
    const { blocks } = editorBlocks(doc);
    expect(blocks.map(block => doc.sliceString(block.from, block.to))).toEqual([
      "paragraph\nwrapped", "- list\n  - nested", "```js\nconst n = 1\n\nconsole.log(n)\n```",
      "| x |\n| --- |\n| 1 |", "$$\nx + y\n\nz\n$$", "last"
    ]);
    expect(blockAt(doc, source.indexOf("title"))).toBeUndefined();
    expect(blockAt(doc, source.indexOf("console"))).toEqual(blocks[2]);
  });

  it("moves an entire table while preserving YAML, untouched whitespace and markup", () => {
    const doc = docOf(source);
    const move = reorderBlock(doc, source.indexOf("| x |"), 0)!;
    const { from, to, insert } = move.changes;
    const next = doc.replace(from, to, docOf(insert));
    expect(next.toString()).toBe(source.replace("| x |\n| --- |\n| 1 |\n\n", "")
      .replace("paragraph", "| x |\n| --- |\n| 1 |\n\nparagraph"));
    expect(next.sliceString(move.from, move.to)).toBe("| x |\n| --- |\n| 1 |");
  });

  it("does not move an unfinished fence or a block across it", () => {
    const doc = docOf("Hello\n\n" + "```\nworld");
    expect(reorderBlock(doc, 0, 2)).toBeUndefined();
    expect(reorderBlock(doc, 7, 0)).toBeUndefined();
  });
});
