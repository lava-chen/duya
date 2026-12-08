import { describe, expect, it } from "vitest";
import { DocStateMirror, findMarkdownProtectedRanges, findUniqueSpan } from "./doc-state-mirror.js";

const save = (rev: number, content: string, doc_id = "doc") => ({ type: "doc.save", doc_id, rev, content } as const);
const settled = (rev: number, target_text: string, doc_id = "doc") => ({
  type: "editor.block_settled" as const, doc_id, rev, block_id: "b", target_text, prev_blocks: [],
});

function protectedText(text: string): string[] {
  return findMarkdownProtectedRanges(text).map(({ from, to }) => text.slice(from, to));
}

describe("document state mirror", () => {
  it("uses exact UTF-16 anchors, counting even overlapping occurrences", () => {
    expect(findUniqueSpan("😀 word", "word")).toEqual({ from: 3, to: 7 });
    expect(findUniqueSpan("banana", "ana")).toBeNull();
    expect(findUniqueSpan("a", "")).toBeNull();
    expect(findUniqueSpan("é", "e\u0301")).toBeNull();
  });

  it("matches one or both literal neighbors without including them in the UTF-16 span", () => {
    const text = "😀 word! word?";
    expect(findUniqueSpan(text, "word", { left: "😀 " })).toEqual({ from: 3, to: 7 });
    expect(findUniqueSpan(text, "word", { right: "?" })).toEqual({ from: 9, to: 13 });
    expect(findUniqueSpan(text, "word", { left: " ", right: "?" })).toEqual({ from: 9, to: 13 });
    expect(findUniqueSpan(text, "word", { left: "😀 ", right: "?" })).toBeNull();
    expect(findUniqueSpan(" x", "x", { left: "" })).toBeNull();
    expect(findUniqueSpan("aaaa", "aa", { right: "a" })).toBeNull();
    expect(findUniqueSpan("é word", "word", { left: "e\u0301 " })).toBeNull();
  });

  it("requires a matching revision and isolates documents", () => {
    const mirror = new DocStateMirror();
    expect(mirror.resolve(settled(2, "target"))).toBeNull();
    expect(mirror.update(save(1, "target"))).toBe(false);
    expect(mirror.update({ type: "editor.doc_idle", doc_id: "doc", rev: 2, full_text: "# title\r\n\r\ntarget" })).toBe(true);
    expect(mirror.resolve(settled(2, "target"))).toEqual({
      docId: "doc", rev: 2, blockId: "b", documentText: "# title\r\n\r\ntarget", blockText: "target", from: 11, to: 17,
    });
    expect(mirror.resolve(settled(2, "target", "other"))).toBeNull();
    expect(mirror.resolve(settled(3, "target"))).toBeNull();
    expect(mirror.resolve(settled(2, "target"))).toBeNull();
    mirror.forget("doc");
    expect(mirror.update(save(0, "target"))).toBe(true);
  });

  it("fails closed on conflicting snapshots and repeated blocks", () => {
    const mirror = new DocStateMirror();
    expect(mirror.update(save(2, "same\n\nsame"))).toBe(true);
    expect(mirror.resolve(settled(2, "same"))).toBeNull();
    expect(mirror.update(save(2, "same\n\nsame"))).toBe(true);
    expect(mirror.update(save(2, "same"))).toBe(false);
    expect(mirror.update(save(2, "same\n\nsame"))).toBe(false);
    expect(mirror.resolve(settled(2, "same"))).toBeNull();
    expect(mirror.update(save(3, "same"))).toBe(true);
    expect(mirror.resolve(settled(3, "same"))?.blockText).toBe("same");
  });
});

describe("Markdown protected ranges", () => {
  it("covers fenced and indented code, inline code, links, URLs and wiki syntax", () => {
    const fenced = "~~~ts\ninside $ code\n~~~";
    const text = `${fenced}\n\n    indented\n\nplain \`\`code \` and $\`\` [label](url_(x)) https://example.org [[Page|label]]`;
    expect(protectedText(text)).toEqual([
      fenced, "    indented", "``code ` and $``", "[label](url_(x))", "https://example.org", "[[Page|label]]",
    ]);
  });

  it("covers escaped markup, closed and unfinished math without using escaped dollars as delimiters", () => {
    const text = "plain \\$5 and $a + b$\r\n\r\n$$\r\nx ^ 2\r\n$$\r\n\r\n$unfinished\r\nplain";
    expect(protectedText(text)).toEqual(["\\$", "$a + b$", "$$\r\nx ^ 2\r\n$$", "$unfinished"]);
    expect(protectedText("before\n$$\nunfinished\n")).toEqual(["$$\nunfinished\n"]);
  });

  it("protects both Markdown hard break forms", () => {
    expect(protectedText("one  \ntwo\\\nthree\nfour")).toEqual(["  \n", "\\\n"]);
  });

  it("covers front matter, HTML, reference links and structural markers", () => {
    const front = "---\ntitle: note\n---";
    expect(protectedText(`${front}\n\n# A [ref][id] and <b>raw</b>\n\n[id]: https://example.org`)).toEqual([
      front, "#", "[ref][id]", "<b>", "</b>", "[id]: https://example.org",
    ]);
  });
});
