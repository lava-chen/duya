import { describe, expect, it } from "vitest";
import {
  checkSyntaxSafety,
  evaluateDiffGuard,
  validateGardenerPatch,
} from "./guardrails.js";
import { runParagraphReflex, runWholeDocGardener } from "./engine/local-reflex.js";
import type { GardenerPatch } from "./protocol.js";

describe("notebook guardrails", () => {
  it("allows L1_SILENT for formatting normalization and small typos", () => {
    const orig = "我想用duya-kerneld做便器机器";
    const next = "我想用 `duya-kerneld` 做编辑器";
    const res = evaluateDiffGuard(orig, next);
    expect(res.decision).toBe("L1_SILENT");
  });

  it("downgrades or rejects large semantic rewrites", () => {
    const orig = "今天写了一段很随意的笔记记录想法";
    const rewritten = "本文旨在系统性地阐述现代知识管理系统的核心架构设计";
    const res = evaluateDiffGuard(orig, rewritten);
    expect(res.decision).toBe("REJECT");
  });

  it("detects unbalanced math and code delimiters", () => {
    expect(checkSyntaxSafety("这里有一个公式 $x^2 + y^2$ 正常闭合").safe).toBe(true);
    expect(checkSyntaxSafety("这里有一个公式 $x^2 + y^2 忘记闭合").safe).toBe(false);
    expect(checkSyntaxSafety("```ts\nconst x = 1;\n```").safe).toBe(true);
    expect(checkSyntaxSafety("```ts\nconst x = 1;").safe).toBe(false);
    expect(checkSyntaxSafety("行内代码 `duya-kerneld` 正常").safe).toBe(true);
    expect(checkSyntaxSafety("行内代码 `duya-kerneld 没闭合").safe).toBe(false);
  });

  it("rejects patches targeting hot-zone or user-locked blocks", () => {
    const patch: GardenerPatch = {
      patch_id: "p-1",
      doc_id: "note.md",
      base_rev: 1,
      block_id: "line-2",
      tier: "L1_SILENT",
      edits: [
        {
          from_offset: 5,
          to_offset: 9,
          expected_text: "便器机器",
          replacement: "编辑器",
          category: "typo",
        },
      ],
    };

    const block = "我想用这个便器机器写一段完整的笔记来记录今天的想法";

    expect(
      validateGardenerPatch({
        patch,
        currentBlockText: block,
        isHotZone: true,
        isUserLocked: false,
      }).accepted,
    ).toBe(false);

    expect(
      validateGardenerPatch({
        patch,
        currentBlockText: block,
        isHotZone: false,
        isUserLocked: true,
      }).accepted,
    ).toBe(false);

    const ok = validateGardenerPatch({
      patch,
      currentBlockText: block,
      isHotZone: false,
      isUserLocked: false,
    });
    expect(ok.accepted).toBe(true);
    expect(ok.effectiveTier).toBe("L1_SILENT");
    expect(ok.patchedText).toBe("我想用这个编辑器写一段完整的笔记来记录今天的想法");
  });
});

describe("paragraph reflex & whole-doc gardener", () => {
  it("normalizes typos, oral math, inline identifiers, and CJK spacing while respecting protected terms", () => {
    const patch = runParagraphReflex({
      docId: "test.md",
      rev: 3,
      blockId: "line-4",
      targetText:
        "我想在本地做一个流畅的Markdown便器机器，把输入法不小心打出的长大错改回来，把格式整理公正干净，并自动识别duya-kerneld和x平方加y平方等表达式。",
    });
    expect(patch).not.toBeNull();
    expect(patch?.tier).toBe("L1_SILENT");
    expect(patch?.edits.some((e) => e.replacement === "编辑器")).toBe(true);
    expect(patch?.edits.some((e) => e.replacement === "打错")).toBe(true);
    expect(patch?.edits.some((e) => e.replacement === "`duya-kerneld`")).toBe(true);
    expect(patch?.edits.some((e) => e.replacement === "$x^2 + y^2$")).toBe(true);

    const protectedPatch = runParagraphReflex({
      docId: "test.md",
      rev: 4,
      blockId: "line-4",
      targetText: "保留duya-kerneld原样",
      protectedTerms: ["duya-kerneld"],
    });
    expect(
      protectedPatch?.edits.some((e) => e.expected_text === "duya-kerneld") ?? false,
    ).toBe(false);
  });

  it("emits L2_MARGIN suggestions for unclosed code fences or math blocks", () => {
    const doc = "# 标题\n\n```ts\nconst a = 1;\n\n正文继续";
    const suggestions = runWholeDocGardener("test.md", 5, doc);
    expect(suggestions.length).toBeGreaterThan(0);
    expect(suggestions[0].line_number).toBe(3);
  });
});

describe("offline whole-note lint", () => {
  it("ignores delimiters inside proper fenced examples and does not push stylistic advice", () => {
    const source = ["````md", "```bash", "$$", "```", "````", "", "这是一个很长但正确的段落。".repeat(60)].join("\n");
    expect(runWholeDocGardener("draft.md", 1, source)).toEqual([]);
  });
  it("points at the actual unmatched tilde fence and math delimiter", () => {
    expect(runWholeDocGardener("draft.md", 1, "正文\n\n~~~~js\nalert(x)\n~~~\n"))
      .toEqual([expect.objectContaining({ line_number: 3, title: "未闭合的代码块" })]);
    expect(runWholeDocGardener("draft.md", 1, "正文\n\n$$\nx^2\n"))
      .toEqual([expect.objectContaining({ line_number: 3, title: "未闭合的公式块" })]);
  });
});
