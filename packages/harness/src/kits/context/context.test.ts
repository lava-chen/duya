import { describe, expect, it } from "vitest";
import type { StateEntryRecord } from "@duya/protocol";
import type {
  HarnessExtension,
  RuntimeHandle,
  VirtualFsClient,
} from "../../extensions/types.js";
import type { CommonControlState } from "../../protocol.js";
import { buildCompactionCommitPatch, findCompactionAnchorIndex } from "./compaction.js";
import { assembleContext, projectConversationMessages } from "./pipeline.js";
import { createTruncationExtension, truncateToolOutput } from "./truncation.js";

function makeEntry(
  seq: number,
  entryId: string,
  kind: string,
  data: unknown,
): StateEntryRecord {
  return {
    actor_id: "a1",
    entry_id: entryId,
    entry_seq: seq,
    parent_id: seq > 1 ? `e_${seq - 1}` : null,
    kind,
    data: data as StateEntryRecord["data"],
    created_at_ms: seq * 100,
  };
}

describe("kits/context (pipeline, compaction, truncation)", () => {
  it("projects from base_entry_id / compaction anchor and keeps KV-cache prefix invariant across dynamicTail updates", async () => {
    const entries: StateEntryRecord[] = [
      makeEntry(1, "e_1", "conversation.user_msg", {
        kind: "conversation.user_msg",
        channelSeq: 1,
        content: [{ type: "text", text: "old message" }],
      }),
      makeEntry(2, "e_2", "conversation.compaction", {
        kind: "conversation.compaction",
        summary: "Earlier discussion summary",
        compactedUpToEntryId: "e_1",
      }),
      makeEntry(3, "e_3", "conversation.user_msg", {
        kind: "conversation.user_msg",
        channelSeq: 2,
        content: [{ type: "text", text: "recent question" }],
      }),
      makeEntry(4, "e_4", "common.system_note", {
        kind: "common.system_note",
        reason: "unknown_effect",
        detail: {},
      }),
    ];

    expect(findCompactionAnchorIndex(entries, "e_2")).toBe(1);
    const projected = projectConversationMessages(entries, "e_2");
    expect(projected).toHaveLength(1);
    expect(projected[0]?.role).toBe("user");
    expect(projected[0]?.content).toEqual([
      { type: "text", text: "[Context Compaction Summary]\nEarlier discussion summary" },
      { type: "text", text: "recent question" },
    ]);

    const ext: HarnessExtension<CommonControlState> = {
      name: "slots",
      async contextSlots() {
        return {
          pinnedPrefix: ["PINNED_AGENTS_MD"],
          dynamicTail: ["<runtime_status>step=2</runtime_status>"],
        };
      },
    };

    const req = await assembleContext({
      baseSystemPrompt: "BASE_SYSTEM",
      state: {
        protocol: "test/v1",
        schemaVersion: 1,
        phase: "running",
        pendingTrap: null,
      },
      entries,
      baseEntryId: "e_2",
      mounts: [],
      extensions: [ext],
    });

    expect(req.system).toBe("BASE_SYSTEM\n\nPINNED_AGENTS_MD");
    expect(req.messages).toHaveLength(1);
    expect(req.messages[0]?.content).toEqual([
      { type: "text", text: "[Context Compaction Summary]\nEarlier discussion summary" },
      { type: "text", text: "recent question" },
      { type: "text", text: "<runtime_status>step=2</runtime_status>" },
    ]);

    const patch = buildCompactionCommitPatch({
      summary: "New summary",
      compactedUpToEntryId: "e_3",
      entryId: "e_compact_2",
    });
    expect(patch.baseEntryId).toBe("e_compact_2");
    expect(patch.appendEntries?.[0]?.entryId).toBe("e_compact_2");
  });

  it("truncates oversized tool output head+tail and offloads full content via /fs", async () => {
    const writes: Array<{ path: string; data: string }> = [];
    const fakeFs = {
      async write(path: string, data: string) {
        writes.push({ path, data });
        return { etag: "et_1", bytesWritten: data.length };
      },
    } as unknown as VirtualFsClient;

    const longText = `${"A".repeat(100)}${"B".repeat(500)}${"Z".repeat(100)}`;
    const truncated = await truncateToolOutput({
      toolCallId: "tc_big",
      output: longText,
      fs: fakeFs,
      options: { maxChars: 200, headChars: 50, tailChars: 50 },
    });

    expect(truncated.truncated).toBe(true);
    expect(truncated.offloadedPath).toBe("/workspace/.duya/tool-outputs/tc_big.txt");
    expect(String(truncated.output)).toContain("AAAA");
    expect(String(truncated.output)).toContain("ZZZZ");
    expect(String(truncated.output)).toContain("/workspace/.duya/tool-outputs/tc_big.txt");
    expect(writes).toEqual([
      { path: "/workspace/.duya/tool-outputs/tc_big.txt", data: longText },
    ]);

    const ext = createTruncationExtension({ maxChars: 200, headChars: 50, tailChars: 50 });
    const hooked = await ext.hooks!.afterToolResult!(
      { toolCallId: "tc_ext", toolName: "bash", ok: true, output: longText },
      { fs: fakeFs } as unknown as RuntimeHandle<CommonControlState>,
    );
    expect(hooked.offloadedPath).toBe("/workspace/.duya/tool-outputs/tc_ext.txt");
  });
});
