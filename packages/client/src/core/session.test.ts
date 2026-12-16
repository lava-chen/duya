import { describe, expect, it, vi } from "vitest";
import type { KernelClient } from "@duya-ai/client-sdk/ws";
import type { ActorRecord, JournalEvent } from "@duya-ai/protocol";
import { DuyaSessionClient } from "./session.js";

function makeActor(id: string, updatedAtMs: number): ActorRecord {
  return {
    actor_id: id,
    parent_actor_id: null,
    fork_source: null,
    root_correlation_id: "corr",
    status: "ACTIVE",
    harness_spec: { type: "template", name: "mock-host-actor" },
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
    metadata: { protocol: "mock.session/v1", traits: ["mock.sample/v1"], title: "Demo" },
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
      let onEventCb: ((e: JournalEvent) => void) | undefined;
    let unwatchCount = 0;
    let entryError: Error | undefined;
    let currentActor = makeActor("a_new", 500);

    const fakeKernel = {
      actors: {
        list: async (opts?: { parent_actor_id?: string }) => ({
          actors: opts?.parent_actor_id ? [] : [makeActor("a_old", 100), makeActor("a_new", 500)],
        }),
        get: async () => ({ actor: currentActor }),
        entries: async (req: { actor_id: string; after_seq?: number | null }) => {
          entryCalls.push({ after_seq: req.after_seq });
          if (entryError) {
            const error = entryError;
            entryError = undefined;
            throw error;
          }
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
                  kind: "mock.input",
                  data: { kind: "mock.input", content: [{ type: "text", text: "hi" }] },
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
                kind: "mock.output",
                data: { kind: "mock.output", value: 42 },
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
        rewind: async (req: { actor_id: string; to_cp_seq: number }) => ({
          actor_id: req.actor_id,
          status: "PARKED" as const,
          cp_seq: 3,
          rewound_to_cp_seq: req.to_cp_seq,
          head_entry_id: null,
          base_entry_id: null,
          journal_seq: 10,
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
          req: { from_seq: number; include_ephemeral?: boolean },
          handlers: { onEvent?: (e: JournalEvent) => void; onDelta?: (d: KernelDeltaPush) => void },
        ) => {
          watchCalls.push({ from_seq: req.from_seq });
          if (req.include_ephemeral) onEventCb = handlers.onEvent;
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
    expect(summaries[0]?.traits).toEqual(["mock.sample/v1"]);

    const handle = await client.openSession("a_new");
    expect(handle.traits).toEqual(["mock.sample/v1"]);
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
    expect(handle.store.getSnapshot().lastJournalSeq).toBe(7);

    entryError = new Error("temporary entry failure");
    await expect(handle.syncEntries()).rejects.toThrow("temporary entry failure");
    await handle.syncEntries();
    expect(handle.store.getSnapshot().actorLastEntrySeq).toBe(2);

    currentActor = {
      ...currentActor,
      status: "PARKED",
      pause_requested: true,
      kill_requested: false,
      last_journal_seq: 8,
    };
    // Reconnect reloads the authoritative Actor and resumes both cursors.
    await handle.resync();
    expect(unwatchCount).toBe(2);
    expect(entryCalls).toEqual([{ after_seq: undefined }, { after_seq: 1 }, { after_seq: 1 }, { after_seq: 2 }]);
    expect(watchCalls).toEqual([{ from_seq: 0 }, { from_seq: 0 }, { from_seq: 7 }, { from_seq: 8 }]);
    expect(handle.store.getSnapshot().entries).toHaveLength(2);
    expect(handle.store.getSnapshot().status).toBe("PARKED");
    expect(handle.store.getSnapshot().pauseRequested).toBe(true);

    const resumed: JournalEvent = {
      actor_id: "a_new", seq: 9, epoch: 1, event_type: "ACTOR_RESUMED",
      correlation_id: null, causation_ref: null, payload: {}, created_at_ms: 600,
    };
    currentActor = { ...currentActor, pause_requested: false, last_journal_seq: 9 };
    onEventCb?.(resumed);
    expect(handle.store.getSnapshot().status).toBe("PARKED");
    await vi.waitFor(() => expect(handle.store.getSnapshot().pauseRequested).toBe(false));

    const forked = await handle.fork({ atCpSeq: 1 });
    expect(forked.actor_id).toBe("a_new_fork");

    // Rewind triggers full replacement sync of entries and updates timeline_gen cleanly.
    currentActor = { ...currentActor, latest_cp_seq: 3, timeline_gen: 1, last_journal_seq: 10 };
    entryCalls.length = 0;
    let rewoundEntries = true;
    const origEntries = fakeKernel.actors.entries;
    fakeKernel.actors.entries = async (req) => {
      if (rewoundEntries && req.after_seq == null) {
        entryCalls.push({ after_seq: req.after_seq });
        return {
          actor_id: req.actor_id,
          cp_seq: 3,
          head_entry_id: null,
          base_entry_id: null,
          actor_last_entry_seq: 2,
          entries: [],
        };
      }
      return origEntries(req);
    };
    const rewound = await handle.rewind!({ toCpSeq: 0, expectedCheckpointSeq: 2 });
    rewoundEntries = false;
    expect(rewound.cp_seq).toBe(3);
    expect(entryCalls).toEqual([{ after_seq: undefined }]);
    expect(handle.store.getSnapshot().entries).toEqual([]);
    expect(handle.store.getSnapshot().headEntryId).toBeNull();

    await handle.close();
  });
});
