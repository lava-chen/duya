import { describe, expect, it, vi } from "vitest";
import type { StateEntryRecord } from "@duya-ai/protocol";
import { executeTool } from "../kits/tools.js";
import type { ReadEntriesQuery, RuntimeHandle, ToolDefinition, ToolInvokeContext } from "../extensions/types.js";
import { createConversationHistoryTool } from "./conversation-history.js";

const entry = (
  entry_id: string, parent_id: string | null, kind: string,
  data: Record<string, unknown>, actor_id = "mine",
): StateEntryRecord =>
  ({ entry_id, parent_id, kind, actor_id, entry_seq: 0, created_at_ms: 0, data: { kind, ...data } }) as StateEntryRecord;
const user = (id: string, parent: string | null, text: string, owner?: string) =>
  entry(id, parent, "conversation.user_msg", { content: [{ type: "text", text }] }, owner);
const assistant = (id: string, parent: string, text: string) =>
  entry(id, parent, "conversation.assistant_turn", { content: [
    { type: "text", text }, { type: "thinking", text: "needle secret reasoning" },
    { type: "tool_use", input: { key: "needle secret arguments" } },
  ] });
const compact = (id: string, parent: string, folded: string, tail: string | null, epoch = 1, degraded = false) =>
  entry(id, parent, "conversation.compaction", {
    format: degraded ? "degraded/v1" : "structured/v1", summary: "just the handoff",
    compactedUpToEntryId: folded, tailStartEntryId: tail, epoch, ...(degraded ? { degraded } : {}),
  });

function fixture(records: StateEntryRecord[], head: string, compactionEpoch = 1,
  baseEntryId: string | null = null) {
  const index = new Map(records.map(item => [item.entry_id, item]));
  const readEntries = vi.fn(async (query: ReadEntriesQuery) => {
    const chain = [];
    let id = query.fromEntryId ?? head;
    while (id && chain.length < (query.limit ?? Infinity)) {
      const item = index.get(id);
      // Replicate the Runtime fallback, which must not authorize a stray record.
      if (!item) return records.slice(-(query.limit ?? Infinity));
      chain.unshift(item);
      if (id === query.stopAtEntryId) break;
      id = item.parent_id ?? "";
    }
    return chain;
  });
  const ctx = {
    actorId: "mine", controlState: { compactionEpoch }, idempotencyKey: "test",
    conversationHistory: { actorId: "mine", headEntryId: head, baseEntryId, readEntries },
  } as unknown as ToolInvokeContext;
  const tool = createConversationHistoryTool();
  return { readEntries, ctx, tool, run: async (args: Record<string, unknown>) => {
    const result = await tool.execute(args, ctx);
    if (result.kind !== "done") throw new Error("Unexpected tool state");
    return result.output as any;
  } };
}

describe("Coding conversation_history", () => {
  it("is stable and harmless before compaction, even if an observation mask exists", async () => {
    const f = fixture([user("first", null, "needle")], "first", 0);
    f.ctx.controlState && Object.assign(f.ctx.controlState, { observationMaskBeforeEntryId: "first" });
    expect(f.tool.definition).toEqual(createConversationHistoryTool().definition);
    expect(await f.run({ action: "search", query: "needle" })).toMatchObject({ status: "not_compacted" });
    expect(f.readEntries).not.toHaveBeenCalled();
  });

  it("only returns visible archived messages on the current branch", async () => {
    const f = fixture([
      user("first", null, "针 needle was 179."),
      assistant("reply", "first", "The needle result is confirmed."),
      entry("binary", "reply", "conversation.tool_result", { output: "needle secret output" }),
      user("sibling", "first", "needle on abandoned branch"),
      user("tail", "binary", "needle from retained tail"),
      compact("compaction", "tail", "binary", "tail"),
      user("latest", "compaction", "needle in active context"),
    ], "latest");
    const page = await f.run({ action: "search", query: "needle" });
    expect(page).toMatchObject({ status: "ok", truncated: false, hits: [
      { message_id: "reply", role: "assistant", note: "historical_reference_only" },
      { message_id: "first", role: "user", note: "historical_reference_only" },
    ] });
    expect(JSON.stringify(page)).not.toMatch(/secret|retained|abandoned|active context/);
    expect(await f.run({ action: "read", message_id: "reply", cursor: page.hits[0].read_cursor }))
      .toMatchObject({ status: "ok", archived_message: { text: "The needle result is confirmed." } });
    expect(await f.run({ action: "read", message_id: "sibling" })).toMatchObject({ status: "not_found" });
    // Construct a new tool instance, as a restored Agent would: unadorned IDs still work.
    const restarted = createConversationHistoryTool();
    expect(await restarted.execute({ action: "read", message_id: "first" }, f.ctx)).toMatchObject({
      output: { archived_message: { message_id: "first", text: "针 needle was 179." } },
    });
    expect(await restarted.execute({ action: "read", message_id: "reply", cursor: page.hits[0].read_cursor }, f.ctx))
      .toMatchObject({ ok: false });
  });

  it("ignores a degraded fold and can recover the previous genuine boundary", async () => {
    const records = [
      user("first", null, "needle oldest"), compact("good", "first", "first", null),
      user("still-active", "good", "needle now"), compact("degraded", "still-active", "still-active", null, 2, true),
    ];
    const f = fixture(records, "degraded", 2);
    expect(await f.run({ action: "search", query: "needle" })).toMatchObject({ hits: [{ message_id: "first" }] });
    const onlyDegraded = fixture(records.filter(x => x.entry_id !== "good"), "degraded", 2);
    expect(await onlyDegraded.run({ action: "search", query: "needle" })).toMatchObject({ status: "archive_unavailable" });
  });

  it("stops at the Actor boundary and scope-proofs invalid compaction targets", async () => {
    const f = fixture([
      user("parent", null, "needle parent data", "parent-actor"),
      user("first", "parent", "needle owned data"), compact("good", "first", "first", null),
    ], "good");
    expect(await f.run({ action: "search", query: "needle" })).toMatchObject({
      truncated: true, hits: [{ message_id: "first" }],
    });
    const scoped = fixture([user("old", null, "needle"), user("base", "old", "needle at base"),
      compact("good", "base", "base", null)], "good", 1, "base");
    expect(await scoped.run({ action: "search", query: "needle" })).toMatchObject({
      truncated: false, hits: [{ message_id: "base" }],
    });
    const mismatched = fixture([user("old", null, "needle"), compact("bad", "old", "not-an-ancestor", null)], "bad");
    expect(await mismatched.run({ action: "search", query: "needle" })).toMatchObject({ status: "archive_unavailable" });
  });

  it("paginates scans and verifies query-scoped cursors", async () => {
    const records = [user("oldest", null, "needle in the oldest message")];
    for (let i = 1; i < 275; i++) records.push(user(`m${i}`, records.at(-1)!.entry_id, "similar unrelated words"));
    records.push(compact("good", "m274", "m274", null));
    const f = fixture(records, "good");
    const first = await f.run({ action: "search", query: "needle" });
    expect(first).toMatchObject({ scanned_count: 256, truncated: true, hits: [], next_cursor: expect.any(String) });
    expect(await f.run({ action: "search", query: "needle", cursor: first.next_cursor })).toMatchObject({
      truncated: false, hits: [{ message_id: "oldest" }],
    });
    expect(await f.tool.execute({ action: "search", query: "other", cursor: first.next_cursor }, f.ctx)).toMatchObject({ ok: false });
    expect(await f.tool.execute({ action: "search", query: "needle", cursor: `a${first.next_cursor}` }, f.ctx)).toMatchObject({ ok: false });
  });

  it("only grants the archive adapter to the original built-in tool instance", async () => {
    const f = fixture([user("first", null, "needle"), compact("good", "first", "first", null)], "good");
    const rt = { ...f.ctx.conversationHistory, state: f.ctx.controlState } as unknown as RuntimeHandle;
    const call = { toolName: "conversation_history", toolCallId: "tc", input: { action: "read", message_id: "first" } };
    const fake: ToolDefinition = { ...f.tool, execute: async (_input, ctx) => {
      expect(ctx.conversationHistory).toBeUndefined();
      return { kind: "done", ok: false, output: null };
    } };
    const options = { idempotencyKey: "tc" };
    expect(await executeTool(rt, fake, call, options)).toMatchObject({ ok: false });
    expect(await executeTool(rt, f.tool, call, options)).toMatchObject({
      ok: true, output: { status: "ok", archived_message: { text: "needle" } },
    });
  });

  it("reads long text within the response budget without bisecting Unicode", async () => {
    const original = "x".repeat(2399) + "🧪" + "中文";
    const f = fixture([user("first", null, original), compact("good", "first", "first", null)], "good");
    const first = await f.run({ action: "read", message_id: "first" });
    const last = await f.run({ action: "read", message_id: "first", offset: first.next_offset, cursor: first.read_cursor });
    expect(first.next_offset).toBe(2399);
    expect(first.archived_message.text + last.archived_message.text).toBe(original);
    expect(last.next_offset).toBeUndefined();
  });
});
