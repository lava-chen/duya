import { describe, expect, it } from "vitest";
import type { KernelClient, KernelDeltaPush } from "@duya/client-sdk/ws";
import type { ActorRecord, JournalEvent } from "@duya/protocol";
import { DuyaSessionClient } from "./session.js";

function makeActor(id: string, updatedAtMs: number): ActorRecord {
  return {
    actor_id: id,
    parent_actor_id: null,
    fork_source: null,
    root_correlation_id: "corr",
    status: "ACTIVE",
    harness_spec: { type: "template", name: "duya-coding" },
    mounts: [{ virtual_path: "/workspace", host_path: "/tmp/proj", mode: "read_write" }],
    budget: {
      max_input_tokens: null,
      max_output_tokens: null,
      max_cost_micros_usd: null,
      max_invocations: null,
      max_read_bytes: null,
    },
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cost_micros_usd: 0,
      invocations: 0,
      read_bytes: 0,
    },
    reserved_usage: {
      input_tokens: 0,
      output_tokens: 0,
      cost_micros_usd: 0,
      invocations: 0,
      read_bytes: 0,
    },
    supervision: {
      on_parent_terminate: "cascade_kill",
      on_parent_cancel: "propagate_cancel",
      on_child_failure: "notify_parent",
    },
    metadata: { protocol: "duya.coding/v1", traits: ["duya.conversation/v1"], title: "Demo" },
    lease_epoch: 1,
    lease_expires_at_ms: null,
    latest_cp_seq: 1,
    last_channel_seq: 0,
    last_journal_seq: 0,
    cancel_gen: 0,
    consecutive_failures: 0,
    max_consecutive_failures: 3,
    wake_at_ms: null,
    pause_requested: false,
    kill_requested: false,
    created_at_ms: 1000,
    updated_at_ms: updatedAtMs,
  };
}

describe("DuyaSessionClient", () => {
  it("lists summaries sorted by updatedAtMs and resyncs on reconnect with from_seq", async () => {
    const watchCalls: Array<{ from_seq: number }> = [];
    const entryCalls: Array<{ after_seq?: number | null }> = [];
    let onDeltaCb: ((d: KernelDeltaPush) => void) | undefined;
    let onEventCb: ((e: JournalEvent) => void) | undefined;
    let unwatchCount = 0;

    const fakeKernel = {
      actors: {
        list: async () => ({
          actors: [makeActor("a_old", 100), makeActor("a_new", 500)],
        }),
        get: async (id: string) => ({ actor: makeActor(id, 500) }),
        entries: async (req: { actor_id: string; after_seq?: number | null }) => {
          entryCalls.push({ after_seq: req.after_seq });
          if (req.after_seq == null) {
            return {
              actor_id: req.actor_id,
              cp_seq: 1,
              head_entry_id: "e_1",
              base_entry_id: null,
              actor_last_entry_seq: 1,
              entries: [
                {
                  actor_id: req.actor_id,
                  entry_id: "e_1",
                  entry_seq: 1,
                  parent_id: null,
                  kind: "conversation.user_msg",
                  data: { kind: "conversation.user_msg", content: [{ type: "text", text: "hi" }] },
                  created_at_ms: 100,
                },
              ],
            };
          }
          return {
            actor_id: req.actor_id,
            cp_seq: 2,
            head_entry_id: "e_2",
            base_entry_id: null,
            actor_last_entry_seq: 2,
            entries: [
              {
                actor_id: req.actor_id,
                entry_id: "e_2",
                entry_seq: 2,
                parent_id: "e_1",
                kind: "conversation.assistant_turn",
                data: { kind: "conversation.assistant_turn", sourceCallId: "c_1", content: [] },
                created_at_ms: 200,
              },
            ],
          };
        },
        fork: async (req: { source_actor_id: string }) => ({
          actor_id: `${req.source_actor_id}_fork`,
          status: "CREATED" as const,
          cp_seq: 1,
        }),
        signal: async () => ({ status: "ACTIVE" as const, cancel_gen: 1 }),
      },
      traps: {
        list: async () => ({ traps: [] }),
        resolve: async () => ({ trap_status: "APPROVED" as const }),
      },
      channels: {
        send: async () => ({ seq: 1, stage: "persisted" as const, actor_woken: true }),
      },
      journal: {
        watch: async (
          req: { from_seq: number },
          handlers: { onEvent?: (e: JournalEvent) => void; onDelta?: (d: KernelDeltaPush) => void },
        ) => {
          watchCalls.push({ from_seq: req.from_seq });
          onEventCb = handlers.onEvent;
          onDeltaCb = handlers.onDelta;
          return {
            subscriptionId: `sub_${watchCalls.length}`,
            unwatch: async () => {
              unwatchCount++;
            },
          };
        },
      },
    } as unknown as KernelClient;

    const client = new DuyaSessionClient(fakeKernel);
    const summaries = await client.listSessionSummaries();
    expect(summaries.map((s) => s.actorId)).toEqual(["a_new", "a_old"]);
    expect(summaries[0]?.traits).toEqual(["duya.conversation/v1"]);

    const handle = await client.openSession("a_new");
    expect(handle.traits).toEqual(["duya.conversation/v1"]);
    onDeltaCb?.({
      frame: "push",
      kind: "delta",
      actor_id: "a_new",
      call_id: "c_1",
      chunk_index: 0,
      data: { type: "text_delta", text: "partial" },
    });
    onEventCb?.({
      actor_id: "a_new",
      seq: 7,
      epoch: 1,
      event_type: "MSG_ADMITTED",
      correlation_id: null,
      causation_ref: null,
      payload: {},
      created_at_ms: 150,
    });
    expect(handle.store.getSnapshot().ephemeralByCallId["c_1"]).toBeDefined();
    expect(handle.store.getSnapshot().lastJournalSeq).toBe(7);

    // Reconnect resync clears ephemeralByCallId, syncs after_seq=1, and watches from_seq=7.
    await handle.resync();
    expect(unwatchCount).toBe(1);
    expect(entryCalls[1]).toEqual({ after_seq: 1 });
    expect(watchCalls).toEqual([{ from_seq: 0 }, { from_seq: 7 }]);
    expect(handle.store.getSnapshot().ephemeralByCallId).toEqual({});
    expect(handle.store.getSnapshot().entries).toHaveLength(2);

    const forked = await handle.fork({ atCpSeq: 1 });
    expect(forked.actor_id).toBe("a_new_fork");

    await handle.close();
  });
});
