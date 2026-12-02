import { describe, expect, it } from "vitest";
import { CONVERSATION_EVENTS, CONVERSATION_TRAIT_ID } from "@duya/harness/traits/conversation";
import { createInitialProjection, reduceSessionProjection } from "./projection.js";

describe("reduceSessionProjection (R4, R5, C2)", () => {
  it("deduplicates ephemeral deltas atomically via sourceCallId and uses actor_last_entry_seq (R4)", () => {
    let state = createInitialProjection("child-1", "duya.coding/v1", "ACTIVE", [CONVERSATION_TRAIT_ID]);
    expect(state.traits).toEqual([CONVERSATION_TRAIT_ID]);

    // 1. Initial load after fork: 2 ancestor entries from parent (entry_seq 4, 5), child hasn't written yet (actor_last_entry_seq=0).
    state = reduceSessionProjection(state, {
      type: "entries_synced",
      reply: {
        actor_id: "child-1",
        cp_seq: 1,
        head_entry_id: "p_2",
        base_entry_id: null,
        actor_last_entry_seq: 0,
        entries: [
          {
            actor_id: "parent-1",
            entry_id: "p_1",
            entry_seq: 4,
            parent_id: null,
            kind: "conversation.user_msg",
            data: { kind: "conversation.user_msg", content: [{ type: "text", text: "hi" }] },
            created_at_ms: 100,
          },
          {
            actor_id: "parent-1",
            entry_id: "p_2",
            entry_seq: 5,
            parent_id: "p_1",
            kind: "conversation.assistant_turn",
            data: { kind: "conversation.assistant_turn", sourceCallId: "c_old", content: [] },
            created_at_ms: 200,
          },
        ],
      },
    });
    expect(state.actorLastEntrySeq).toBe(0);
    expect(state.entries).toHaveLength(2);

    // 2. Streaming model deltas + process stdout/stderr deltas arrive.
    state = reduceSessionProjection(state, {
      type: "delta",
      push: {
        frame: "push",
        kind: "delta",
        actor_id: "child-1",
        call_id: "c_1",
        chunk_index: 0,
        data: { type: "text_delta", text: "Hel" },
      },
    });
    state = reduceSessionProjection(state, {
      type: "delta",
      push: {
        frame: "push",
        kind: "delta",
        actor_id: "child-1",
        call_id: "c_1",
        chunk_index: 1,
        data: { type: "text_delta", text: "lo" },
      },
    });
    state = reduceSessionProjection(state, {
      type: "delta",
      push: {
        frame: "push",
        kind: "delta",
        actor_id: "child-1",
        call_id: "c_proc",
        chunk_index: 0,
        data: { stream: "stdout", chunk: "ok\n" },
      },
    });
    expect(state.ephemeralByCallId["c_1"]?.text).toBe("Hello");
    expect(state.ephemeralByCallId["c_proc"]?.kind).toBe("process");
    expect(state.ephemeralByCallId["c_proc"]?.stdout).toBe("ok\n");

    // 3. Authoritative commit arrives with sourceCallId="c_1" -> c_1 removed atomically, c_proc stays.
    state = reduceSessionProjection(state, {
      type: "entries_synced",
      reply: {
        actor_id: "child-1",
        cp_seq: 2,
        head_entry_id: "e_child_1",
        base_entry_id: null,
        actor_last_entry_seq: 1,
        entries: [
          {
            actor_id: "child-1",
            entry_id: "e_child_1",
            entry_seq: 1,
            parent_id: "p_2",
            kind: "conversation.assistant_turn",
            data: {
              kind: "conversation.assistant_turn",
              sourceCallId: "c_1",
              content: [{ type: "text", text: "Hello" }],
            },
            created_at_ms: 300,
          },
        ],
      },
    });
    expect(state.actorLastEntrySeq).toBe(1);
    expect(state.entries).toHaveLength(3);
    expect(state.ephemeralByCallId["c_1"]).toBeUndefined();
    expect(state.ephemeralByCallId["c_proc"]).toBeDefined();

    // 4. Conversation events toggle running state without protocol-specific hardcoding.
    state = reduceSessionProjection(state, {
      type: "journal_event",
      event: {
        actor_id: "child-1",
        seq: 1,
        epoch: 1,
        event_type: CONVERSATION_EVENTS.ASSISTANT_TURN_COMMITTED,
        correlation_id: null,
        causation_ref: null,
        payload: { stop_reason: "tool_use" },
        created_at_ms: 310,
      },
    });
    expect(state.running).toBe(true);

    state = reduceSessionProjection(state, {
      type: "journal_event",
      event: {
        actor_id: "child-1",
        seq: 2,
        epoch: 1,
        event_type: CONVERSATION_EVENTS.TURN_CANCELLED,
        correlation_id: null,
        causation_ref: null,
        payload: {},
        created_at_ms: 320,
      },
    });
    expect(state.running).toBe(false);

    state = reduceSessionProjection(state, {
      type: "journal_event",
      event: {
        actor_id: "child-1",
        seq: 3,
        epoch: 1,
        event_type: "MSG_ADMITTED",
        correlation_id: null,
        causation_ref: null,
        payload: {},
        created_at_ms: 330,
      },
    });
    expect(state.running).toBe(true);

    state = reduceSessionProjection(state, {
      type: "journal_event",
      event: {
        actor_id: "child-1",
        seq: 4,
        epoch: 1,
        event_type: CONVERSATION_EVENTS.TURN_FAILED,
        correlation_id: null,
        causation_ref: null,
        payload: { message: "Model upstream HTTP 401" },
        created_at_ms: 340,
      },
    });
    expect(state.running).toBe(false);
  });

  it("clears orphaned ephemeral streams on EFFECT_FAILED / ACTOR_CANCELLED and reconnect (R5)", () => {
    let state = createInitialProjection("a1", null, "ACTIVE");
    state = reduceSessionProjection(state, {
      type: "delta",
      push: {
        frame: "push",
        kind: "delta",
        actor_id: "a1",
        call_id: "c_fail",
        chunk_index: 0,
        data: { type: "text_delta", text: "partial" },
      },
    });
    state = reduceSessionProjection(state, {
      type: "delta",
      push: {
        frame: "push",
        kind: "delta",
        actor_id: "a1",
        call_id: "c_custom",
        chunk_index: 0,
        data: { custom: 123 },
      },
    });
    expect(state.ephemeralByCallId["c_custom"]?.kind).toBe("raw");

    // EFFECT_FAILED deletes only c_fail.
    state = reduceSessionProjection(state, {
      type: "journal_event",
      event: {
        actor_id: "a1",
        seq: 10,
        epoch: 1,
        event_type: "EFFECT_FAILED",
        correlation_id: null,
        causation_ref: null,
        payload: { call_id: "c_fail" },
        created_at_ms: 500,
      },
    });
    expect(state.ephemeralByCallId["c_fail"]).toBeUndefined();
    expect(state.ephemeralByCallId["c_custom"]).toBeDefined();

    // ACTOR_PARKED clears remaining ephemeral entries.
    state = reduceSessionProjection(state, {
      type: "journal_event",
      event: {
        actor_id: "a1",
        seq: 11,
        epoch: 1,
        event_type: "ACTOR_PARKED",
        correlation_id: null,
        causation_ref: null,
        payload: {},
        created_at_ms: 600,
      },
    });
    expect(state.status).toBe("PARKED");
    expect(state.ephemeralByCallId).toEqual({});
  });
});
