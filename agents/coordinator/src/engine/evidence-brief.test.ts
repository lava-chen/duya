import { describe, expect, it } from "vitest";
import type { StateEntryRecord } from "@duya-ai/protocol";
import { MAX_EVIDENCE_BRIEF_CHARS, assembleWorkerEvidenceBrief } from "./evidence-brief.js";

function entry(
  entry_seq: number,
  kind: string,
  data: StateEntryRecord["data"],
  entry_id = `e-${entry_seq}`,
): StateEntryRecord {
  return {
    actor_id: "w-1",
    entry_id,
    entry_seq,
    parent_id: entry_seq > 1 ? `e-${entry_seq - 1}` : null,
    kind,
    data,
    created_at_ms: entry_seq * 10,
  };
}

describe("assembleWorkerEvidenceBrief", () => {
  it("scopes scanning to the matching jobId in chronological order even with reversed pagination", () => {
    const olderJobEntries = [
      entry(1, "conversation.user_msg", { delegationTaskId: "job:old", content: [{ type: "text", text: "old task" }] }),
      entry(2, "conversation.assistant_turn", {
        content: [{ type: "tool_use", id: "tc_old", name: "write", input: { path: "old.ts" } }],
      }),
      entry(3, "conversation.tool_result", { toolCallId: "tc_old", ok: true }),
    ];
    const currentJobEntries = [
      entry(4, "conversation.user_msg", { delegationTaskId: "job:cur", content: [{ type: "text", text: "cur task" }] }),
      entry(5, "conversation.assistant_turn", {
        content: [{ type: "tool_use", id: "tc_cur", name: "edit", input: { path: "src/app.ts" } }],
      }),
      entry(6, "conversation.tool_result", { toolCallId: "tc_cur", ok: true }),
    ];

    // Feed pages in reversed order plus a duplicate entry to simulate overlapping pagination.
    const reversed = [currentJobEntries[2]!, currentJobEntries[0]!, currentJobEntries[1]!, currentJobEntries[1]!, ...olderJobEntries.reverse()];
    const brief = assembleWorkerEvidenceBrief(reversed, "job:cur");

    expect(brief.version).toBe(1);
    expect(brief.coverage).toEqual({ scannedEntries: 3, totalToolEvents: 1, truncated: false });
    expect(brief.actualTouchedPaths).toEqual(["src/app.ts"]);
    expect(brief.events).toEqual([
      {
        provenance: "worker_session",
        sequence: 1,
        toolCallId: "tc_cur",
        name: "edit",
        paths: ["src/app.ts"],
        status: "ok",
      },
    ]);
  });

  it("collects actualTouchedPaths only from succeeded mutating file tools and deduplicates them", () => {
    const entries = [
      entry(1, "conversation.assistant_turn", {
        content: [
          { type: "tool_use", id: "t1", name: "write", input: { path: "src/a.ts" } },
          { type: "tool_use", id: "t2", name: "edit", input: { path: "src/a.ts" } },
          { type: "tool_use", id: "t3", name: "apply_patch", input: { path: "src/b.ts" } },
          { type: "tool_use", id: "t4", name: "write", input: { path: "src/failed.ts" } },
          { type: "tool_use", id: "t5", name: "edit", input: { path: "src/is-error.ts" } },
          { type: "tool_use", id: "t6", name: "write", input: { path: "src/unknown.ts" } },
          { type: "tool_use", id: "t7", name: "read", input: { path: "src/read-only.ts" } },
          { type: "tool_use", id: "t8", name: "deliver_file", input: { path: "out/report.md" } },
        ],
      }),
      entry(2, "conversation.tool_result", { toolCallId: "t1", ok: true }),
      entry(3, "conversation.tool_result", { toolUseId: "t2", ok: true }),
      entry(4, "conversation.tool_result", { toolCallId: "t3", ok: true }),
      entry(5, "conversation.tool_result", { toolCallId: "t4", ok: false }),
      entry(6, "conversation.tool_result", { toolUseId: "t5", isError: true }),
      entry(7, "conversation.tool_result", { toolCallId: "t7", ok: true }),
      entry(8, "conversation.tool_result", { toolCallId: "t8", ok: true }),
    ];

    const brief = assembleWorkerEvidenceBrief(entries);

    expect(brief.actualTouchedPaths).toEqual(["src/a.ts", "src/b.ts"]);
    expect(brief.events.find(e => e.toolCallId === "t4")?.status).toBe("error");
    expect(brief.events.find(e => e.toolCallId === "t5")?.status).toBe("error");
    expect(brief.events.find(e => e.toolCallId === "t6")?.status).toBe("unknown");
    expect(brief.coverage.truncated).toBe(false);
  });

  it("counts shell tool outcomes and caps failedSamples at 5 items of <= 160 chars", () => {
    const longFailCmd = `npm test -- --filter=${"x".repeat(220)}`;
    const entries = [
      entry(1, "conversation.assistant_turn", {
        content: [
          { type: "tool_use", id: "s1", name: "bash", input: { command: "npm run lint" } },
          { type: "tool_use", id: "s2", name: "run_shell", input: { command: "npm test -- one" } },
          { type: "tool_use", id: "s3", name: "shell", input: { command: "npm test -- two" } },
          { type: "tool_use", id: "s4", name: "bash", input: { command: "npm test -- three" } },
          { type: "tool_use", id: "s5", name: "bash", input: { command: "npm test -- four" } },
          { type: "tool_use", id: "s6", name: "bash", input: { command: longFailCmd } },
          { type: "tool_use", id: "s7", name: "bash", input: { command: "npm test -- six" } },
          { type: "tool_use", id: "s8", name: "bash", input: { command: "npm test -- hanging" } },
        ],
      }),
      entry(2, "conversation.tool_result", { toolCallId: "s1", ok: true }),
      entry(3, "conversation.tool_result", { toolCallId: "s2", ok: false }),
      entry(4, "conversation.tool_result", { toolCallId: "s3", ok: false }),
      entry(5, "conversation.tool_result", { toolCallId: "s4", ok: false }),
      entry(6, "conversation.tool_result", { toolCallId: "s5", ok: false }),
      entry(7, "conversation.tool_result", { toolCallId: "s6", ok: false }),
      entry(8, "conversation.tool_result", { toolCallId: "s7", ok: false }),
    ];

    const brief = assembleWorkerEvidenceBrief(entries);

    expect(brief.commandSummary.total).toBe(8);
    expect(brief.commandSummary.succeeded).toBe(1);
    expect(brief.commandSummary.failed).toBe(6);
    expect(brief.commandSummary.failedSamples).toHaveLength(5);
    for (const sample of brief.commandSummary.failedSamples) {
      expect(sample.length).toBeLessThanOrEqual(160);
    }
    expect(brief.commandSummary.failedSamples[4]?.endsWith("...")).toBe(true);
    expect(brief.coverage.truncated).toBe(true);
  });

  it("enforces maxChars JSON budget by trimming oldest events and setting coverage.truncated", () => {
    const entries: StateEntryRecord[] = [];
    for (let i = 1; i <= 120; i++) {
      entries.push(
        entry(i * 2 - 1, "conversation.assistant_turn", {
          content: [{ type: "tool_use", id: `tc_${i}`, name: "bash", input: { command: `echo step-${i}-${"a".repeat(60)}` } }],
        }),
        entry(i * 2, "conversation.tool_result", { toolCallId: `tc_${i}`, ok: true }),
      );
    }

    const brief = assembleWorkerEvidenceBrief(entries, undefined, MAX_EVIDENCE_BRIEF_CHARS);
    expect(JSON.stringify(brief).length).toBeLessThanOrEqual(MAX_EVIDENCE_BRIEF_CHARS);
    expect(brief.coverage.truncated).toBe(true);
    expect(brief.coverage.totalToolEvents).toBe(120);
    expect(brief.commandSummary.total).toBe(120);
    expect(brief.commandSummary.succeeded).toBe(120);
    expect(brief.events.length).toBeGreaterThan(0);
    expect(brief.events.length).toBeLessThan(120);
    // Most recent event is preserved when trimming from oldest.
    expect(brief.events.at(-1)?.toolCallId).toBe("tc_120");

    const tight = assembleWorkerEvidenceBrief(entries, undefined, 250);
    expect(JSON.stringify(tight).length).toBeLessThanOrEqual(250);
    expect(tight.coverage.truncated).toBe(true);
    expect(tight.events).toEqual([]);
  });

  it("ignores fabricated claims in assistant prose and subagent_result receipts", () => {
    const entries = [
      entry(1, "conversation.user_msg", { delegationTaskId: "job:1", content: [{ type: "text", text: "Fix bug" }] }),
      entry(2, "conversation.assistant_turn", {
        content: [
          { type: "text", text: "I edited src/fake.ts and ran npm test which passed 100%." },
        ],
      }),
      entry(3, "coding.subagent_result", {
        task_id: "job:1",
        status: "completed",
        summary: "Edited src/phantom.ts and executed bash npm test (0 failures).",
        changed_files: ["src/phantom.ts"],
        verification: ["npm test passed"],
      }),
    ];

    const brief = assembleWorkerEvidenceBrief(entries, "job:1");

    expect(brief.events).toEqual([]);
    expect(brief.actualTouchedPaths).toEqual([]);
    expect(brief.commandSummary).toEqual({ total: 0, succeeded: 0, failed: 0, failedSamples: [] });
    expect(brief.coverage).toEqual({ scannedEntries: 3, totalToolEvents: 0, truncated: false });
  });
});
