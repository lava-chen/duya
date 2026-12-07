import { describe, expect, it } from "vitest";
import {
  estimateMessagesTokens,
  estimateRequestTokens,
  estimateTextTokens,
  MODEL_CONTEXT_SCHEMA_KEY,
} from "@duya/ai/catalog";
import type { ResourceDescriptor, StateEntryRecord } from "@duya-ai/protocol";
import { findUsageBaseline, resolveContextBudget, resolveProfileBudget } from "./budget.js";
import { chunkSegments } from "./snapshot-template.js";
import { planCodingCompaction } from "./compaction.js";

function descriptor(id: string, contextWindow: unknown, maxOutputTokens: unknown): ResourceDescriptor {
  return {
    resource: `/models/${id}`,
    action: "complete",
    description: null,
    args_schema: { [MODEL_CONTEXT_SCHEMA_KEY]: { contextWindow, maxOutputTokens } } as ResourceDescriptor["args_schema"],
    result_schema: null,
    side_effect: false,
    fast_path: false,
  };
}

describe("coding context budget", () => {
  it("scales with the active model and reserves output plus safety headroom", async () => {
    const resources = { list: async () => [
      descriptor("small", 128_000, 8_192),
      descriptor("large", 1_000_000, 64_000),
    ] };
    const large = resolveContextBudget(await resolveProfileBudget(resources, "/models/large"));
    expect(large).toMatchObject({
      window: 1_000_000, budget: 950_848, outputReserve: 32_768, safetyTokens: 16_384,
    });
    const small = resolveContextBudget(await resolveProfileBudget(resources, "small"));
    expect(small).toMatchObject({ window: 128_000, budget: 113_408, outputReserve: 8_192 });
    expect(resolveContextBudget(await resolveProfileBudget(resources, "large", {
      maxWorkingTokens: 50_000, outputReserveTokens: 12_000,
    })).budget).toBe(50_000);
  });

  it("falls back on unavailable metadata and rejects malformed values", async () => {
    const missing = { list: async () => { throw new Error("not available"); } };
    const malformed = { list: async () => [descriptor("default", "1000000", -1)] };
    expect(resolveContextBudget(await resolveProfileBudget(missing, "default")).knownWindow).toBeUndefined();
    expect(await resolveProfileBudget(malformed, "default")).toEqual({});
  });

  it("does not compact million-token models at the old fixed watermark", () => {
    const input = {
      entries: [],
      fixedTokens: 110_000,
      state: { lastModelCallAtMs: null },
      nowMs: 0,
    };
    expect(planCodingCompaction({ ...input, policy: { contextWindow: 1_000_000 } }))
      .toMatchObject({ action: "none", reason: "below_watermark" });
    expect(planCodingCompaction({ ...input, policy: { contextWindow: 128_000 } }))
      .toMatchObject({ action: "none", reason: "no_safe_boundary" });
  });

  it("charges injected rules, schemas, CJK, image attachments and tool results", () => {
    const messages = [{
      role: "user" as const,
      content: [
        { type: "text" as const, text: "代码选区" },
        { type: "image" as const, url: "data:image/png;base64," + "a".repeat(100_000) },
        { type: "tool_result" as const, content: "result", ok: true, toolUseId: "call" },
      ],
    }];
    expect(estimateTextTokens("测试中文")).toBeGreaterThan(estimateTextTokens("abcd"));
    expect(estimateMessagesTokens(messages)).toBeGreaterThan(1_500);
    expect(estimateMessagesTokens(messages)).toBeLessThan(1_600);
    expect(estimateRequestTokens({
      system: [{ text: "Workspace rules" }],
      tools: [{ name: "read", description: "Read a file", inputSchema: { type: "object" } }],
      messages,
    })).toBeGreaterThan(estimateMessagesTokens(messages));
  });

  it("bounds L2 chunks for dense text instead of using an ASCII ratio", () => {
    const chunks = chunkSegments(["中".repeat(800), "文".repeat(800), "tail"], 150);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.every((chunk) => estimateTextTokens(chunk) <= 150)).toBe(true);
    expect(chunks.join("\n")).toContain("omitted");
  });

  it("uses measured usage only for a matching profile and a current view", () => {
    const entries = [{
      entry_id: "entry",
      data: { kind: "conversation.assistant_turn", modelProfile: "large",
        usage: { inputTokens: 500, outputTokens: 50, cacheReadTokens: 800, cacheWriteTokens: 100 } },
    }] as StateEntryRecord[];
    expect(findUsageBaseline(entries, null, "large")?.tokens).toBe(1_450);
    expect(findUsageBaseline(entries, null, "small")).toBeNull();
    expect(findUsageBaseline(entries, "entry", "large")).toBeNull();
  });
});
