import { describe, expect, it, vi } from "vitest";
import type { StateEntryRecord } from "@duya-ai/protocol";
import { findSubagentResult, recoverSubagentResult, resultFromAssistant } from "./results.js";

function entry(data: StateEntryRecord["data"], seq: number, kind = "coding.subagent_result", parent_id: string | null = null): StateEntryRecord {
  return { actor_id: "child", entry_id: `entry-${seq}`, entry_seq: seq, parent_id,
    kind, data, created_at_ms: seq };
}

describe("findSubagentResult", () => {
  it("selects the latest well-formed result for the exact task", () => {
    const result = { task_id: "task-1", status: "completed", summary: "done", changed_files: [],
      verification: ["tested"], artifacts: [], open_questions: [] };
    const entries = [entry(result, 1), entry({ ...result, task_id: "task-2" }, 2),
      entry({ ...result, verification: [1] }, 3)];
    expect(findSubagentResult(entries, "task-1")).toEqual(result);
    expect(findSubagentResult(entries, "unknown")).toBeNull();
  });

  it("uses the authorized child entries API and propagates permission failures", async () => {
    const entries = vi.fn().mockRejectedValue(new Error("CAPABILITY_DENIED"));
    await expect(recoverSubagentResult({ entries }, "child", "task", {
      status: "failed", reason: "child failed",
    })).rejects.toThrow("CAPABILITY_DENIED");
    expect(entries).toHaveBeenCalledWith({ actor_id: "child", head_entry_id: null, after_seq: null, limit: 100 });
  });

  it("uses the latest committed task result before building a failure fallback", async () => {
    const result = { task_id: "task", status: "completed", summary: "done", changed_files: [],
      verification: [], artifacts: [], open_questions: [] };
    const entries = vi.fn().mockResolvedValue({ entries: [entry(result, 1)] });
    await expect(recoverSubagentResult({ entries }, "child", "task", {
      status: "failed", reason: "process failed after completion",
    })).resolves.toEqual(result);
  });

  it("includes the authorized terminal reason and consumed usage in a budget failure", async () => {
    const usage = { input_tokens: 100, output_tokens: 10, cost_micros_usd: 2, invocations: 1, read_bytes: 42 };
    const entries = vi.fn().mockResolvedValue({ entries: [], status: "TERMINATED", usage,
      terminal_reason: { reason: "budget_exhausted", field: "input_tokens" } });
    const result = await recoverSubagentResult({ entries }, "child", "task", { status: "failed", reason: "ended" });
    expect(result).toMatchObject({ status: "budget_exhausted", usage });
    expect(result.summary).toContain("input_tokens");
  });
});

it("bounds structured receipts before they are committed or sent", () => {
  const result = resultFromAssistant("task", JSON.stringify({
    summary: "x".repeat(8000),
    changed_files: Array.from({ length: 50 }, () => "y".repeat(500)),
  }));
  expect(result.summary).toHaveLength(4000);
  expect(result.changed_files).toHaveLength(20);
  expect(result.changed_files[0]).toHaveLength(250);
});

it("reads at most three authorized pages and never includes a different task's answer", async () => {
  const entries = vi.fn()
    .mockResolvedValueOnce({ entries: [entry({ turnId: "other", content: [{ type: "text", text: "unrelated" }] }, 5,
      "conversation.assistant_turn", "entry-4")], terminal_reason: { reason: "cancelled" } })
    .mockResolvedValueOnce({ entries: [entry({ turnId: "requested", content: [{ type: "text", text: "partial" }] }, 4,
      "conversation.assistant_turn", "entry-3")] })
    .mockResolvedValueOnce({ entries: [entry({ turnId: "requested", delegationTaskId: "task" }, 3,
      "conversation.user_msg", "entry-2")] });
  const result = await recoverSubagentResult({ entries }, "child", "task", { status: "failed", reason: "ended" });
  expect(result).toMatchObject({ status: "cancelled", summary: expect.stringContaining("partial") });
  expect(result.summary).not.toContain("unrelated");
  expect(entries).toHaveBeenCalledTimes(3);
  expect(entries).toHaveBeenNthCalledWith(3, { actor_id: "child", head_entry_id: "entry-3", after_seq: null, limit: 100 });
});
