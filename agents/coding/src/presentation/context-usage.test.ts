import type { StateEntryRecord } from "@duya-ai/protocol";
import { describe, expect, it } from "vitest";
import { latestRequestContext } from "./context-usage.js";

function entry(data: StateEntryRecord["data"]): StateEntryRecord {
  return { actor_id: "actor", entry_id: "id", entry_seq: 1, parent_id: null, created_at_ms: 0,
    kind: "conversation.assistant_turn", data };
}

describe("latest request context", () => {
  it("uses total reported input, with cached input counted exactly once", () => {
    const usage = latestRequestContext([entry({ kind: "conversation.assistant_turn",
      usage: { inputTokens: 1_200, cacheReadTokens: 600, cacheWriteTokens: 200, outputTokens: 200 },
      codingContext: { messages: 600, system: 900, tools: 300, mcpTools: 200, window: 10_000, inputLimit: 7_000 },
    })]);
    expect(usage).toMatchObject({ input: 2000, reportedInput: 2000, cache: { cacheReadTokens: 600, cacheWriteTokens: 200, hitRate: 0.3 }, reportedOutput: 200,
      estimatedInput: 2000, percent: 20, inputLimit: 7000, categories: [
        { key: "messages", tokens: 600 }, { key: "mcpTools", tokens: 200 }, { key: "tools", tokens: 300 }, { key: "system", tokens: 900 },
      ] });
  });

  it("distinguishes a provider-reported 0% cache hit rate from no cache telemetry", () => {
    const usage = { inputTokens: 1500, outputTokens: 40 };
    const withUsage = (cacheReadTokens?: number) => latestRequestContext([entry({
      kind: "conversation.assistant_turn",
      usage: { ...usage, ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}) },
    })]);
    expect(withUsage()?.cache).not.toHaveProperty("hitRate");
    expect(withUsage()?.cache).not.toHaveProperty("cacheReadTokens");
    expect(withUsage(0)?.cache).toMatchObject({ hitRate: 0, cacheReadTokens: 0 });
  });

  it("does not invent the model limit or reuse older stats for newer requests", () => {
    const older = entry({ kind: "conversation.assistant_turn", codingContext: { window: 900, system: 100 } });
    const latest = entry({ kind: "conversation.assistant_turn", codingContext: { messages: 75 },
      usage: { inputTokens: 0, outputTokens: 0 } });
    expect(latestRequestContext([older, latest])).toMatchObject({
      input: 75, reportedInput: undefined, reportedOutput: undefined, window: undefined, percent: undefined,
    });
    expect(latestRequestContext([])).toBeNull();
  });
});
