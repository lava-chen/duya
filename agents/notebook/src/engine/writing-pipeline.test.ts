import { describe, expect, it, vi } from "vitest";
import type { NeuralAuditEvent } from "../protocol.js";
import { requestNotebookReview } from "./notebook-model.js";
import { runNeuralReflex, buildFastReviewInput } from "./neural-reflex.js";
import { NotebookScheduler } from "./scheduler.js";
import { hasReviewBudget } from "./review-policy.js";
import { runTierZero } from "./tier-zero.js";
import { blockImeRule, personalImeRules, recordImeAcceptance } from "../memory/personal-ime.js";

const signal = new AbortController().signal;
function event(snapshot: string, line = 1): NeuralAuditEvent {
  return { type: "editor.audit", request_id: crypto.randomUUID(), tier: "fast", doc_id: "notebook", rev: 5,
    title: "Writing", snapshot, line, protected_terms: [] };
}
const codeOp = { expected_text: "snake_case", left_ctx: "Use ", right_ctx: " here",
  replacement: "`snake_case`", category: "inline_code" };

describe("Notebook writing pipeline (offline)", () => {
  it("keeps Tier 0 local, handles mixed spacing, and does not change fenced content", () => {
    const targetText = "用API调用";
    const input = { docId: "notebook", rev: 1, blockId: "line-1", targetText };
    expect(runTierZero(input, targetText, 0)?.edits.map(edit => edit.replacement)).toEqual([" ", " "]);
    expect(runTierZero(input, `\`\`\`md\n${targetText}\n\`\`\``, 6)).toBeNull();
  });

  it("uses the nearest completed paragraph as a bounded review checkpoint", () => {
    const input = buildFastReviewInput(event("Distant chapter\n\nStable checkpoint context\n\nTarget paragraph with a typo", 5));
    expect(input?.text).toContain("Stable checkpoint context");
    expect(input?.text).not.toContain("Distant chapter");
    expect(input?.text).toContain("Target paragraph with a typo");
  });
  it("sends the checkpoint delta and surrounding target to the fast model", async () => {
    const request = vi.fn(async (_input: { text: string }) => ({ ops: [] }));
    await runNeuralReflex({ ...event("Hello world."), change_from: 6, removed_text: "earth", changed_text: "world" }, request, signal);
    const input = JSON.parse(request.mock.calls[0][0].text);
    expect(input.target).toBe("Hello world.");
    expect(input.changed_since_last_review).toEqual({ from: 6, removed: "earth", inserted: "world" });
  });

  it("offers one substantial style-matched rewrite of the changed sentence without writing it", async () => {
    const readOnly = "先交代边界。";
    const plain = "采用这个设计会让操作变得更简单一点。";
    const rewrite = "这个设计的好处很直接：少做几步，就能办完同一件事。";
    const unchangedAfter = "这里暂时不展开。";
    const source = readOnly + plain + unchangedAfter;
    const proposal = { expected_text: plain, replacement: rewrite, category: "expression", left_ctx: readOnly, right_ctx: unchangedAfter };
    const request = vi.fn(async (_input: { system: string; text: string }) => ({
      ops: [{ expected_text: readOnly, replacement: "先讲重点。", category: "expression" }, proposal, proposal],
    }));
    const result = await runNeuralReflex({
      ...event("我习惯先讲取舍，再落到行动。\n\n" + source, 3), change_from: readOnly.length + plain.length - 1,
      changed_text: "。", removed_text: "",
    }, request, signal);
    const input = request.mock.calls[0][0];
    expect(input.system).toContain("author’s voice");
    expect(JSON.parse(input.text)).toMatchObject({
      editable_sentences: [plain], context: { previous_paragraph: "我习惯先讲取舍，再落到行动。" },
    });
    expect(result.suggestions).toHaveLength(0);
    expect(result.patch).toMatchObject({ tier: "L1_SILENT",
      edits: [{ expected_text: plain, replacement: rewrite, category: "expression" }] });
  });

  it("rejects out-of-scope, typo-only, number-changing and Markdown-breaking edits", async () => {
    const target = "因为延迟降了 25%，所以体验好一点。";
    const requestEvent = { ...event(target), change_from: 0, changed_text: target };
    const cases = [
      { expected_text: target, replacement: "延迟降低 50%，操作更流畅。", category: "expression" },
      { expected_text: target, replacement: "[延迟降低 25%](https://example.com)。", category: "expression" },
      { expected_text: "降了", replacement: "降低", category: "grammar" },
    ];
    for (const op of cases) {
      expect(await runNeuralReflex(requestEvent, async () => ({ ops: [op] }), signal)).toEqual({ suggestions: [] });
    }
    const request = vi.fn();
    await runNeuralReflex({ ...requestEvent, changed_text: "unrelated" }, request, signal);
    expect(request).not.toHaveBeenCalled();
  });

  it("only sends the target and bounded context through the fast model seam", async () => {
    const request = vi.fn(async () => ({ ops: [codeOp] }));
    const result = await runNeuralReflex(event("private distant prose\n\n\nUse snake_case here", 4), request, signal);
    expect(request.mock.calls[0]).toBeDefined();
    expect(JSON.stringify(request.mock.calls[0])).not.toContain("private distant prose");
    expect(result.patch?.edits[0]).toMatchObject({ from_offset: 4, to_offset: 14, replacement: "`snake_case`" });
  });

  it("reviews all lines of one completed block and preserves the precise second-line anchor", async () => {
    const source = "First prose line\nUse snake_case here";
    const request = vi.fn(async () => ({ ops: [codeOp] }));
    const result = await runNeuralReflex({ ...event(source), line_end: 2 }, request, signal);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining(JSON.stringify(source)) }), signal);
    expect(result.patch?.edits[0]).toMatchObject({ from_offset: source.indexOf("snake_case") });
    expect(await runNeuralReflex({ ...event(source), line_end: 3 }, request, signal)).toEqual({ suggestions: [] });
  });

  it("limits local normalization to straightforward spacing and punctuation, not prose hyphens", () => {
    const text = "说明,然后用API查询 up-to-date 文档";
    const input = { docId: "notebook", rev: 1, blockId: "line-1", targetText: text };
    expect(runTierZero(input, text, 0)?.edits.map(edit => [edit.expected_text, edit.replacement])).toEqual([
      [",", "，"], ["", " "], ["", " "],
    ]);
  });

  it.each([
    ["I'm 比较烦 today", { expected_text: "比较烦", replacement: "令人困扰", category: "ime" }],
    ["I typed snake_case then snake_case", { ...codeOp, left_ctx: "", right_ctx: "" }],
    ["Use snake_case here", { ...codeOp, replacement: "`snake_cate`" }],
    ["Use snake_case here", { ...codeOp, left_ctx: "changed " }],
    ["Use `snake_case` here", { ...codeOp, left_ctx: "`", right_ctx: "`" }],
    ["Try x平方 here", { expected_text: "x平方", replacement: "$x^3$", category: "latex" }],
    ["Try x平方 here", { expected_text: "x平方", replacement: "$\\frac{$", category: "latex" }],
    ["技术出版设计需要进一步评审", { expected_text: "出版设计", replacement: "初版设计", category: "ime" }],
  ])("never silently applies dubious output to %s", async (text, op) => {
    const result = await runNeuralReflex(event(text), async () => ({ ops: [op] }), signal);
    expect(result.patch).toBeUndefined();
  });

  it("does not run models on a fully protected line", async () => {
    const request = vi.fn();
    await runNeuralReflex(event("```ts\nUse snake_case here\n```", 2), request, signal);
    expect(request).not.toHaveBeenCalled();
  });

  it("prevents duplicate neural work and drops results after cancellation", async () => {
    const run = vi.fn(async () => ({ suggestions: [] }));
    const scheduler = new NotebookScheduler(run);
    await scheduler.submit(event("hello"), signal);
    await scheduler.submit(event("hello"), signal);
    expect(run).toHaveBeenCalledTimes(1);
    let finish!: () => void;
    const late = new NotebookScheduler(async () => { await new Promise<void>(resolve => { finish = resolve; }); return { suggestions: [] }; });
    const request = event("edited");
    const pending = late.submit(request, signal);
    late.cancel(request.request_id);
    finish();
    expect(await pending).toBeUndefined();
  });

  it("degrades to local-only on provider failure and allows retry", async () => {
    const run = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ suggestions: [] });
    const scheduler = new NotebookScheduler(run);
    expect(await scheduler.submit(event("hello"), signal)).toMatchObject({ unavailable: true });
    expect(await scheduler.submit(event("hello"), signal)).not.toHaveProperty("unavailable");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("uses profile-scoped structured calls and only a slow request carries prefix hints", async () => {
    const invoke = vi.fn().mockResolvedValue({ output: { content: [{ type: "tool_use", name: "submit_review", input: { suggestions: [] } }] } });
    expect(await requestNotebookReview({ invoke }, "slow", { system: "rule", schema: {}, text: "edit", prefix: "stable" }, signal)).toEqual({ suggestions: [] });
    expect(invoke).toHaveBeenCalledWith("/models/notebook-slow", "complete", expect.objectContaining({
      system: [{ text: "rule", cacheHint: "prefix_boundary" }], toolChoice: { name: "submit_review" },
      messages: [{ role: "user", content: [{ type: "text", text: "stable", cacheHint: "prefix_boundary" }, { type: "text", text: "edit" }] }],
    }), expect.objectContaining({ signal }));
  });

  it("requires enough change or an explicit directive for a slow review", () => {
    expect(hasReviewBudget("one", "one! ")).toBe(false);
    expect(hasReviewBudget("one", "one\ntwo\nthree\nfour")).toBe(true);
    expect(hasReviewBudget("", "a".repeat(120))).toBe(true);
    expect(hasReviewBudget("one", "one\n//ai write a recap")).toBe(true);
  });

  it("promotes only plausible, explicitly accepted IME pairs with three different targets and blocks on revert", () => {
    let profile = recordImeAcceptance([], "出版设计", "初版设计", "doc1:line1");
    profile = recordImeAcceptance(profile, "出版设计", "初版设计", "doc1:line1");
    profile = recordImeAcceptance(profile, "比较烦", "令人困扰", "doc1:line2");
    profile = recordImeAcceptance(profile, "出版设计", "初版设计", "doc2:line1");
    expect(personalImeRules(profile)).toEqual({});
    profile = recordImeAcceptance(profile, "出版设计", "初版设计", "doc2:line2");
    expect(personalImeRules(profile)).toEqual({ 出版设计: "初版设计" });
    expect(personalImeRules(blockImeRule(profile, "出版设计"))).toEqual({});
  });
});

describe("Notebook background formatting is conservative around research notes", () => {
  const edits = (text: string) => runTierZero({ docId: "draft", rev: 1, blockId: "line-1", targetText: text }, text, 0)?.edits ?? [];

  it("recognizes a simple expression without changing its variables or exponents", () => {
    expect(edits("公式用 x平方加 y立方 表达，继续说明变量的物理含义。")).toEqual([
      expect.objectContaining({ expected_text: "x平方加 y立方", replacement: "$x^2 + y^3$", category: "latex" }),
    ]);
    expect(edits("保留 max平方 和 sample_x平方 的原始表达。").some(item => item.category === "latex")).toBe(false);
  });

  it("does not retouch Markdown, quoted examples, shell paths or flags", () => {
    const text = "不要修改「便器机器」和 “year_id”，保留 ~/paper/my_data.csv、results/foo_bar.md、--duya-kernel-host 与 @sea_level。";
    expect(edits(text)).toEqual([]);
    expect(edits("合法变量 use_stats 和双语API可以整理。").some(item =>
      item.expected_text === "use_stats" && item.replacement === "`use_stats`")).toBe(true);
  });

  it("skips an over-budget paste rather than doing quadratic work in a typing callback", () => {
    expect(edits("调用API".repeat(560))).toEqual([]);
  });
});

it("uses boundary anchors in the exact structured tool shape and keeps the next block private", async () => {
  const first = "snake_case";
  const call = vi.fn(async () => ({ ops: [{ expected_text: first, replacement: "`snake_case`",
    category: "inline_code", left_ctx: "", right_ctx: "" }] }));
  const response = await runNeuralReflex(event("a `internal_old` note\n\n\n\n" + first + "\n\n`live_private`", 5), call, signal);
  expect(response.patch?.edits[0]).toMatchObject({ from_offset: 0, to_offset: first.length });
  const payload = JSON.stringify(call.mock.calls);
  expect(payload).not.toContain("live_private");
  expect(payload).not.toContain("internal_old");
});

it("rechecks identical wording when its nearby context changes", async () => {
  const run = vi.fn(async () => ({ suggestions: [] }));
  const scheduler = new NotebookScheduler(run);
  await scheduler.submit(event("Unit: mm\nx^2", 2), signal);
  await scheduler.submit(event("Unit: mm\nx^2", 2), signal);
  await scheduler.submit(event("Unit: °C\nx^2", 2), signal);
  expect(run).toHaveBeenCalledTimes(2);
});

it("preserves date notation, section identifiers, and quantities while spacing Latin words", () => {
  const targetText = "第3章：2026年12月7日，3小时内用API处理。";
  const patch = runTierZero({ docId: "notebook", rev: 1, blockId: "line-1", targetText }, targetText, 0);
  expect(patch?.edits.map(item => targetText.slice(item.from_offset - 1, item.from_offset + 1))).toEqual(["用A", "I处"]);
});

it("accepts unique anchors without left_ctx/right_ctx and keeps only safe rationale", async () => {
  const target = "采用这个设计会让整体操作流程变得更简单一些。";
  const replacement = "这个设计能把操作流程精简几步。";
  const clean = await runNeuralReflex(
    event(target),
    async () => ({ ops: [{ expected_text: target, replacement, category: "expression", reason: "表达更直接紧凑" }] }),
    signal,
  );
  expect(clean.patch?.note).toBe("表达更直接紧凑");

  const unsafeReason = await runNeuralReflex(
    event(target),
    async () => ({ ops: [{ expected_text: target, replacement, category: "expression", reason: "See https://example.com" }] }),
    signal,
  );
  expect(unsafeReason.patch).toBeDefined();
  expect(unsafeReason.patch?.note).toBeUndefined();
});

it("allows ime typos in editable mode as L2_MARGIN while keeping silent writes blocked", async () => {
  const target = "使用编缉器处理数据。";
  const result = await runNeuralReflex(
    { ...event(target), change_from: 0, changed_text: target },
    async () => ({ ops: [{ expected_text: "编缉器", replacement: "编辑器", category: "ime", reason: "常见同音错字" }] }),
    signal,
  );
  expect(result.patch).toBeUndefined();
  expect(result.suggestions).toHaveLength(1);
  expect(result.suggestions[0]).toMatchObject({ note: "常见同音错字", patch: { tier: "L2_MARGIN" } });
});

it("supports explicit mode with selection span and never deduplicates explicit runs against ambient", async () => {
  const target = "前言部分。采用这个设计会让整体操作变得稍微冗余一些。结尾。";
  const from = target.indexOf("采用");
  const to = target.indexOf("结尾");
  const selected = target.slice(from, to);
  const replacement = "这一设计可以减少多余步骤。";
  const res = await runNeuralReflex(
    { ...event(target), mode: "tighten", selection: { from, to } },
    async () => ({ ops: [{ expected_text: selected, replacement, category: "expression", reason: "删去冗余修饰" }] }),
    signal,
  );
  expect(res.patch).toBeUndefined();
  expect(res.suggestions).toHaveLength(1);
  expect(res.suggestions[0]).toMatchObject({ note: "删去冗余修饰", patch: { tier: "L2_MARGIN", edits: [{ expected_text: selected, replacement }] } });

  const run = vi.fn(async () => ({ suggestions: [] }));
  const scheduler = new NotebookScheduler(run);
  await scheduler.submit(event("hello"), signal);
  await scheduler.submit({ ...event("hello"), mode: "polish" }, signal);
  expect(run).toHaveBeenCalledTimes(2);
});
