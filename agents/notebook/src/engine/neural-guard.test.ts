import { describe, expect, it } from "vitest";
import { DocStateMirror } from "./doc-state-mirror.js";
import { validateNeuralSpans, type NeuralGuardInput, type SparseSpan } from "./neural-guard.js";

const span = (expected_text: string, replacement: string, category: SparseSpan["category"] = "inline_code") =>
  ({ expected_text, replacement, category });

function verify(
  documentText: string,
  spans: unknown,
  options: Pick<NeuralGuardInput, "ime" | "protectedTerms"> = {},
  targetText = documentText,
) {
  const mirror = new DocStateMirror();
  mirror.update({ type: "doc.save", doc_id: "doc", rev: 1, content: documentText });
  const context = mirror.resolve({
    type: "editor.block_settled", doc_id: "doc", rev: 1, block_id: "block", target_text: targetText, prev_blocks: [],
  });
  if (!context) throw new Error("Invalid test fixture");
  return validateNeuralSpans({ context, spans, ...options });
}

const decision = (text: string, candidate: SparseSpan) => verify(text, [candidate]).decision;

describe("neural span validation", () => {
  it("produces sorted block-relative, UTF-16 gardener edits independently of model order", () => {
    const block = "😀 use foo_bar and Class.method now";
    expect(verify(`Intro\n\n${block}\n\n[link](/preserve)`, [
      span("Class.method", "`Class.method`"), span("foo_bar", "`foo_bar`"),
    ], {}, block)).toEqual({ decision: "L1_SILENT", edits: [
      { from_offset: 7, to_offset: 14, expected_text: "foo_bar", replacement: "`foo_bar`", category: "inline_code" },
      { from_offset: 19, to_offset: 31, expected_text: "Class.method", replacement: "`Class.method`", category: "inline_code" },
    ] });
  });

  it("rejects untrusted offsets, unchanged, empty, oversized and invisible text", () => {
    const text = "foo_bar";
    for (const candidate of [
      { ...span(text, `\`${text}\``), from_offset: 0 }, span(text, text), span(text, ""), span(text, "a".repeat(257)),
      span(text, "a\u202eb", "grammar"), span(text, "a\ud800b", "grammar"), span(text, "a\nb", "uncertain"),
    ]) expect(verify(text, [candidate]).decision).toBe("REJECT");
    expect(verify(text, []).decision).toBe("REJECT");
    expect(verify(text, Array(9).fill(span(text, `\`${text}\``))).decision).toBe("REJECT");
  });

  it("rejects missing, repeated and overlapping anchors atomically", () => {
    const wrap = span("foo_bar", "`foo_bar`");
    expect(decision("foo_baz", wrap)).toBe("REJECT");
    expect(decision("foo_bar foo_bar", wrap)).toBe("REJECT");
    expect(verify("foo_bar", [wrap, span("bar", "baz", "grammar")]).decision).toBe("REJECT");
  });

  it("uses both contexts to select an exact block-relative anchor and emits only the edit", () => {
    const block = "😀 foo_bar! 😀 foo_bar? other foo_bar?";
    const wrap = span("foo_bar", "`foo_bar`");
    expect(decision(block, { ...wrap, left_ctx: "😀 " })).toBe("REJECT");
    expect(decision(block, { ...wrap, right_ctx: "?" })).toBe("REJECT");
    expect(verify(`Intro\n\n${block}`, [{ ...wrap, left_ctx: "😀 ", right_ctx: "?" }], {}, block)).toEqual({
      decision: "L1_SILENT",
      edits: [{
        from_offset: 15, to_offset: 22, expected_text: "foo_bar", replacement: "`foo_bar`", category: "inline_code",
      }],
    });
    expect(decision("word.word word", { ...span("word", "term", "grammar"), left_ctx: " " })).toBe("L2_MARGIN");
  });

  it("rejects malformed, stale, nonadjacent, and out-of-block context", () => {
    const wrap = span("foo_bar", "`foo_bar`");
    for (const context of ["", null, 0, "a".repeat(257), "\n", "\u202e", "\ud800"]) {
      for (const key of ["left_ctx", "right_ctx"]) {
        expect(verify("use foo_bar now", [{ ...wrap, [key]: context }]).decision).toBe("REJECT");
      }
    }
    expect(decision("use foo_bar now", { ...wrap, left_ctx: "use" })).toBe("REJECT");
    expect(decision("use foo_bar now", { ...wrap, right_ctx: " Now" })).toBe("REJECT");
    expect(verify("use foo_bar now", [{ ...wrap, left_ctx: "use " }], {}, "foo_bar now").decision).toBe("REJECT");
  });

  it("still rejects protected and overlapping edits selected by context", () => {
    const text = "`foo_bar` and foo_bar";
    const wrap = span("foo_bar", "`foo_bar`");
    expect(decision(text, { ...wrap, left_ctx: "`" })).toBe("REJECT");
    expect(decision(text, { ...wrap, left_ctx: "` and " })).toBe("L1_SILENT");
    expect(verify(text, [
      { ...wrap, left_ctx: " and " },
      { ...span("bar", "baz", "grammar"), left_ctx: "and foo_" },
    ]).decision).toBe("REJECT");
  });

  it("checks full-document protections and terms that extend outside the target", () => {
    const wrap = span("foo_bar", "`foo_bar`");
    for (const document of ["~~~\nfoo_bar\n~~~", "$$\nfoo_bar\n$$", "[foo_bar](url)", "[[foo_bar]]", "``foo_bar``"]) {
      expect(verify(document, [wrap], {}, "foo_bar").decision).toBe("REJECT");
    }
    expect(verify("use foo_bar now", [wrap], { protectedTerms: ["foo_bar now"] }, "use foo_bar").decision).toBe("REJECT");
  });

  it("only silently wraps unchanged standalone technical identifiers", () => {
    expect(decision("use foo_bar now", span("foo_bar", "`foo_baz`"))).toBe("REJECT");
    expect(decision("use long-term now", span("long-term", "`long-term`"))).toBe("L2_MARGIN");
    expect(decision("use foo_bar/baz now", span("foo_bar", "`foo_bar`"))).toBe("REJECT");
  });

  it("silently admits only notation-preserving, valid KaTeX from the narrow math grammar", () => {
    expect(decision("Formula: a平方加b立方 next", span("a平方加b立方", "$a^2 + b^3$", "latex"))).toBe("L1_SILENT");
    expect(decision("Formula: a^2 + b next", span("a^2 + b", "$a^2 + b$", "latex"))).toBe("L1_SILENT");
    expect(decision("Formula: a平方 next", span("a平方", "$a^3$", "latex"))).toBe("L2_MARGIN");
    expect(decision("Formula: word next", span("word", "$\\sqrt{2}$", "latex"))).toBe("L2_MARGIN");
    for (const replacement of ["$\\frac{1}{$", "$\\unknown{x}$", "$\\href{https://example.org}{x}$", "$$x$$", "x$"]) {
      expect(decision("Formula: word next", span("word", replacement, "latex"))).toBe("REJECT");
    }
  });

  it("never treats a model's IME label or homophony alone as permission to silently change text", () => {
    const text = "使用编缉器。";
    const edit = span("编缉器", "编辑器", "ime");
    const approvedReplacements = new Map([["编缉器", "编辑器"]]);
    const result = (keys: readonly [string, string | undefined], approved = approvedReplacements) =>
      verify(text, [edit], { ime: { approvedReplacements: approved, keysForHan: (han) => han === "缉" ? keys[0] : keys[1] } });
    expect(decision(text, edit)).toBe("L2_MARGIN");
    expect(result(["ji", "ji"], new Map()).decision).toBe("L2_MARGIN");
    expect(result(["ji", undefined]).decision).toBe("L2_MARGIN");
    expect(result(["ji", "qi"]).decision).toBe("L2_MARGIN");
    expect(result(["ji", "ju"]).decision).toBe("L1_SILENT");
    expect(result(["ji", "ji"])).toEqual({ decision: "L1_SILENT", edits: [
      { from_offset: 2, to_offset: 5, expected_text: "编缉器", replacement: "编辑器", category: "typo" },
    ] });
  });

  it("rejects removing or introducing Markdown hard breaks", () => {
    const edit = span("note", "text", "grammar");
    expect(decision("a note  \nnext", edit)).toBe("L2_MARGIN");
    expect(decision("a note  \nnext", { ...edit, expected_text: "note  " })).toBe("REJECT");
    expect(decision("a note\nnext", { ...edit, replacement: "text  " })).toBe("REJECT");
    expect(decision("a note\nnext", { ...edit, replacement: "text\\" })).toBe("REJECT");
  });

  it("keeps grammar and uncertain changes in L2 and rejects compound markup effects", () => {
    expect(decision("He go home", span("go", "goes", "grammar"))).toBe("L2_MARGIN");
    expect(verify("Use foo_bar today", [span("foo_bar", "`foo_bar`"), span("today", "now", "uncertain")]).decision).toBe("L2_MARGIN");
    expect(decision("a note", span("note", "[link](/new)", "grammar"))).toBe("REJECT");
    expect(verify("ab note", [span("a", "#", "grammar"), span("b", "#", "grammar")]).decision).toBe("REJECT");
  });
});
