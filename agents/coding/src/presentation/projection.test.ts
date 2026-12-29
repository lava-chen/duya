import { describe, expect, it } from "vitest";
import { CONVERSATION_EVENTS, CONVERSATION_TRAIT_ID } from "../wire/conversation.js";
import { createInitialProjection, isSessionRunning, reduceSessionProjection } from "./projection.js";

describe("reduceSessionProjection (R4, R5, C2)", () => {
  it("clears discarded output deltas without committing an assistant reply", () => {
    const initial = createInitialProjection("actor", "duya.coding/v1", "ACTIVE", [CONVERSATION_TRAIT_ID]);
    const streaming = reduceSessionProjection(initial, {
      type: "delta", push: { frame:"push", kind:"delta", actor_id:"actor", call_id:"c_partial",
        chunk_index:0, data:{type:"text_delta",text:"unfinished"} },
    });
    expect(streaming.ephemeralByCallId.c_partial?.text).toBe("unfinished");
    const next = reduceSessionProjection(streaming, {
      type:"entries_synced", reply:{ actor_id:"actor", cp_seq:1, head_entry_id:"discarded", base_entry_id:null,
        actor_last_entry_seq:1, entries:[{ actor_id:"actor",entry_id:"discarded",entry_seq:1,parent_id:null,
          kind:"coding.model_response", data:{sourceCallId:"c_partial",status:"discarded",stopReason:"max_tokens"},created_at_ms:0 }] },
    });
    expect(next.ephemeralByCallId.c_partial).toBeUndefined();
    expect(next.entries.some(entry => entry.kind === "conversation.assistant_turn")).toBe(false);
  });

  it("clears a timed-out model's partial tool call without hiding a different live call", () => {
    const initial = createInitialProjection("actor", "duya.coding/v1", "ACTIVE", [CONVERSATION_TRAIT_ID]);
    const delta = (state: typeof initial, call_id: string, chunk_index: number) => reduceSessionProjection(state, {
      type: "delta", push: { frame: "push", kind: "delta", actor_id: "actor", call_id, chunk_index,
        data: { type: "tool_call_delta", toolCallId: "incomplete", name: "grep", argsDelta: "{" } },
    });
    const running = delta(delta(initial, "c_timeout", 0), "c_live", 0);
    expect(running.ephemeralByCallId.c_timeout?.toolCalls.incomplete?.name).toBe("grep");
    const ended = reduceSessionProjection(running, { type: "journal_event", event: {
      actor_id: "actor", epoch: 1, seq: 42, event_type: "EFFECT_UNKNOWN",
      correlation_id: null, causation_ref: null, payload: { call_id: "c_timeout", reason: "timeout_mid_side_effect" },
      created_at_ms: 1,
    } });
    expect(ended.ephemeralByCallId.c_timeout).toBeUndefined();
    expect(ended.ephemeralByCallId.c_live).toBeDefined();
    expect(delta(ended, "c_timeout", 1)).toBe(ended);
  });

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
    expect(state.status).toBe("ACTIVE");
    expect(isSessionRunning(state)).toBe(false);
    expect(state.ephemeralByCallId).toEqual({});
  });

  it("projects duya.interaction/v1 widgets, statuses, monotonic notifications, and interaction lifecycle", () => {
    let state = createInitialProjection("a1", "duya.coding/v1", "ACTIVE", ["duya.interaction/v1"]);

    state = reduceSessionProjection(state, {
      type: "ephemeral",
      push: {
        frame: "push",
        kind: "ephemeral",
        actor_id: "a1",
        topic: "ui.widget",
        correlation_id: null,
        coalesce: false,
        payload: { key: "todo", placement: "aboveEditor", content: ["[~] 1: test"] },
      },
    });
    expect(state.widgetsByKey["todo"]).toEqual({
      key: "todo",
      placement: "aboveEditor",
      content: ["[~] 1: test"],
    });

    state = reduceSessionProjection(state, {
      type: "ephemeral",
      push: {
        frame: "push",
        kind: "ephemeral",
        actor_id: "a1",
        topic: "ui.widget",
        correlation_id: null,
        coalesce: false,
        payload: { key: "todo", content: null },
      },
    });
    expect(state.widgetsByKey["todo"]).toBeUndefined();

    state = reduceSessionProjection(state, {
      type: "ephemeral",
      push: {
        frame: "push",
        kind: "ephemeral",
        actor_id: "a1",
        topic: "ui.status",
        correlation_id: null,
        coalesce: false,
        payload: { key: "lint", text: "ok" },
      },
    });
    expect(state.statusesByKey["lint"]).toBe("ok");

    state = reduceSessionProjection(state, {
      type: "ephemeral",
      push: {
        frame: "push",
        kind: "ephemeral",
        actor_id: "a1",
        topic: "ui.notify",
        correlation_id: null,
        coalesce: false,
        payload: { message: "saved", level: "info" },
      },
    });
    expect(state.notifications).toEqual([{ seq: 1, message: "saved", level: "info" }]);
    expect(state.nextNotifySeq).toBe(2);

    // Durable interaction.requested sets pendingInteraction, and matching tool_result clears it.
    state = reduceSessionProjection(state, {
      type: "entries_synced",
      reply: {
        actor_id: "a1",
        cp_seq: 1,
        head_entry_id: "e_req",
        actor_last_entry_seq: 1,
        entries: [
          {
            actor_id: "a1",
            entry_id: "e_req",
            entry_seq: 1,
            parent_id: null,
            kind: "interaction.requested",
            data: {
              kind: "interaction.requested",
              id: "q_tc1",
              uiKind: "coding.question",
              toolCallId: "tc1",
              toolName: "ask_user",
              payload: { questions: [] },
            },
            created_at_ms: 100,
          },
        ],
      },
    });
    expect(state.pendingInteraction?.id).toBe("q_tc1");
    expect(state.running).toBe(false);

    state = reduceSessionProjection(state, {
      type: "entries_synced",
      reply: {
        actor_id: "a1",
        cp_seq: 2,
        head_entry_id: "e_res",
        actor_last_entry_seq: 2,
        entries: [
          {
            actor_id: "a1",
            entry_id: "e_res",
            entry_seq: 2,
            parent_id: "e_req",
            kind: "conversation.tool_result",
            data: {
              kind: "conversation.tool_result",
              toolCallId: "tc1",
              toolName: "ask_user",
              ok: true,
              output: { q1: "yes" },
            },
            created_at_ms: 200,
          },
        ],
      },
    });
    expect(state.pendingInteraction).toBeNull();
  });

  it("clears stale ephemeral streams on ACTOR_CRASH_BACKOFF so retry epochs do not duplicate output", () => {
    let state = createInitialProjection("a1", "duya.coding/v1", "ACTIVE");
    state = reduceSessionProjection(state, {
      type: "delta",
      push: {
        kind: "delta",
        actor_id: "a1",
        call_id: "call_epoch1",
        chunk_index: 0,
        data: { type: "text_delta", text: "Hey! What can I help" },
      },
    });
    expect(Object.keys(state.ephemeralByCallId)).toEqual(["call_epoch1"]);

    state = reduceSessionProjection(state, {
      type: "journal_event",
      event: {
        actor_id: "a1",
        seq: 7,
        epoch: 1,
        event_type: "ACTOR_CRASH_BACKOFF",
        correlation_id: null,
        causation_ref: null,
        payload: { reason: "process exited (exit status: 1)" },
        created_at_ms: 1000,
      },
    });
    expect(state.ephemeralByCallId).toEqual({});

    state = reduceSessionProjection(state, {
      type: "delta",
      push: {
        kind: "delta",
        actor_id: "a1",
        call_id: "call_epoch2",
        chunk_index: 0,
        data: { type: "text_delta", text: "Hey! What can I help you with?" },
      },
    });
    expect(Object.keys(state.ephemeralByCallId)).toEqual(["call_epoch2"]);
    expect(state.ephemeralByCallId.call_epoch2?.text).toBe("Hey! What can I help you with?");
  });

  it("replaces projection entries and resets turn/interaction state on rewind", () => {
    let state = createInitialProjection("a1", "duya.coding/v1", "ACTIVE");
    state = reduceSessionProjection(state, {
      type: "entries_synced",
      reply: {
        actor_id: "a1",
        cp_seq: 2,
        head_entry_id: "e_turn",
        base_entry_id: null,
        actor_last_entry_seq: 2,
        entries: [
          {
            actor_id: "a1",
            entry_id: "e_msg",
            entry_seq: 1,
            parent_id: null,
            kind: "conversation.user_msg",
            data: { kind: "conversation.user_msg", content: [{ type: "text", text: "hi" }] },
            created_at_ms: 100,
          },
          {
            actor_id: "a1",
            entry_id: "e_turn",
            entry_seq: 2,
            parent_id: "e_msg",
            kind: "coding.turn_state",
            data: { kind: "coding.turn_state", turnId: "t1", status: "waiting_for_interaction" },
            created_at_ms: 110,
          },
        ],
      },
    });
    expect(state.turnId).toBe("t1");
    expect(state.turnStatus).toBe("waiting_for_interaction");
    expect(state.running).toBe(true);

    // Rewind to cp_seq = 0 replaces entries with [] and resets headEntryId, turnStatus, and running.
    state = reduceSessionProjection(state, {
      type: "entries_synced",
      replace: true,
      reply: {
        actor_id: "a1",
        cp_seq: 3,
        head_entry_id: null,
        base_entry_id: null,
        actor_last_entry_seq: 2,
        entries: [],
      },
    });
    expect(state.entries).toEqual([]);
    expect(state.headEntryId).toBeNull();
    expect(state.turnId).toBeNull();
    expect(state.turnStatus).toBe("idle");
    expect(state.running).toBe(false);
    expect(state.pendingInteraction).toBeNull();
  });

  it("matches full replace incrementally for turnStatus, backgroundInteraction, permissionState, requestContext, and dedup/no-op", () => {
    const entries = [
      {
        actor_id: "a1",
        entry_id: "e1",
        entry_seq: 1,
        parent_id: null,
        kind: "coding.turn_state",
        data: { kind: "coding.turn_state", turnId: "t1", status: "streaming" },
        created_at_ms: 10,
      },
      {
        actor_id: "a1",
        entry_id: "e2",
        entry_seq: 2,
        parent_id: "e1",
        kind: "conversation.assistant_turn",
        data: {
          kind: "conversation.assistant_turn",
          content: [{ type: "text", text: "ok" }],
          codingContext: { messages: 120, window: 1000 },
        },
        created_at_ms: 20,
      },
      {
        actor_id: "a1",
        entry_id: "e3",
        entry_seq: 3,
        parent_id: "e2",
        kind: "interaction.requested",
        data: {
          kind: "interaction.requested",
          id: "bg1",
          uiKind: "coding.approval",
          toolCallId: "tc_bg1",
          toolName: "bash",
          payload: { command: "ls" },
          background: true,
        },
        created_at_ms: 30,
      },
      {
        actor_id: "a1",
        entry_id: "e4",
        entry_seq: 4,
        parent_id: "e3",
        kind: "coding.permission_state",
        data: {
          kind: "coding.permission_state",
          state: {
            mode: "auto",
            sessionRules: [],
            persistedRules: [],
          },
        },
        created_at_ms: 40,
      },
      {
        actor_id: "a1",
        entry_id: "e5",
        entry_seq: 5,
        parent_id: "e4",
        kind: "coding.turn_state",
        data: { kind: "coding.turn_state", turnId: "t1", status: "executing_tools" },
        created_at_ms: 50,
      },
      {
        actor_id: "a1",
        entry_id: "e6",
        entry_seq: 6,
        parent_id: "e5",
        kind: "interaction.resolved",
        data: {
          kind: "interaction.resolved",
          id: "bg1",
          background: true,
        },
        created_at_ms: 60,
      },
      {
        actor_id: "a1",
        entry_id: "e7",
        entry_seq: 7,
        parent_id: "e6",
        kind: "conversation.user_msg",
        data: { kind: "conversation.user_msg", content: [{ type: "text", text: "next" }] },
        created_at_ms: 70,
      },
    ];

    let inc = createInitialProjection("a1", "duya.coding/v1", "ACTIVE");
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      inc = reduceSessionProjection(inc, {
        type: "entries_synced",
        reply: {
          actor_id: "a1",
          cp_seq: i + 1,
          head_entry_id: entry.entry_id,
          base_entry_id: null,
          actor_last_entry_seq: entry.entry_seq,
          entries: [entry],
        },
      });
      // Verify no-op fast path returns the exact same object reference.
      const noop = reduceSessionProjection(inc, {
        type: "entries_synced",
        reply: {
          actor_id: "a1",
          cp_seq: i + 1,
          head_entry_id: entry.entry_id,
          base_entry_id: null,
          actor_last_entry_seq: entry.entry_seq,
          entries: [],
        },
      });
      expect(noop).toBe(inc);

      // Compare incremental state against a fresh full replace of entries[0..i].
      const full = reduceSessionProjection(createInitialProjection("a1", "duya.coding/v1", "ACTIVE"), {
        type: "entries_synced",
        replace: true,
        reply: {
          actor_id: "a1",
          cp_seq: i + 1,
          head_entry_id: entry.entry_id,
          base_entry_id: null,
          actor_last_entry_seq: entry.entry_seq,
          entries: entries.slice(0, i + 1),
        },
      });
      expect(inc.turnId).toBe(full.turnId);
      expect(inc.turnStatus).toBe(full.turnStatus);
      expect(inc.backgroundInteraction).toEqual(full.backgroundInteraction);
      expect(inc.permissionState).toEqual(full.permissionState);
      expect(inc.requestContext).toEqual(full.requestContext);
      expect(inc.entries).toEqual(full.entries);
      if (i === 2) {
        expect(inc.backgroundInteraction?.id).toBe("bg1");
      }
      if (i === 3) {
        expect(inc.permissionState?.mode).toBe("auto");
      }
    }

    expect(inc.requestContext).toEqual({ inputTokens: 120, windowTokens: 1000, estimated: true });
    expect(inc.permissionState).toEqual({ mode: "auto", sessionRules: [], persistedRules: [] });

    // Replaying an already-seen batch (including stale turn/background entries) must not duplicate or regress state.
    const dup = reduceSessionProjection(inc, {
      type: "entries_synced",
      reply: {
        actor_id: "a1",
        cp_seq: entries.length,
        head_entry_id: "e7",
        base_entry_id: null,
        actor_last_entry_seq: 7,
        entries: [entries[0]!, entries[2]!],
      },
    });
    expect(dup.entries).toBe(inc.entries);
    expect(dup.turnStatus).toBe("executing_tools");
    expect(dup.backgroundInteraction).toBeNull();
    expect(dup.permissionState).toEqual(inc.permissionState);
    expect(dup.requestContext).toEqual(inc.requestContext);
  });
});
