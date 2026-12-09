import { expect, it, vi } from "vitest";
import type { RuntimeHandle } from "../shared.js";
import { CODING_PROTOCOL_ID, type CodingControlState } from "../../protocol.js";
import { waitAgentTool } from "../tools/agents.js";
import { runCodingToolQueue } from "./scheduler.js";
import { createCodingActor } from "./actor.js";
import type { ChannelMessage } from "@duya-ai/protocol";

it.each(["parked", "ready", "interrupted"] as const)("persists a child wait and handles %s", async (status) => {
  const target = { child_actor_id: "child", task_id: "task" };
  let state = { protocol: CODING_PROTOCOL_ID, schemaVersion: 1, phase: "running", pendingTrap: null,
    activeTurnId: "turn", turnId: "turn", turnStatus: "executing_tools",
    childAgents: { child: { role: "explorer", mode: "one_shot", taskId: "task" } },
    pendingToolCalls: [{ toolCallId: "call", toolName: "wait_agent", input: { mode: "all", targets: [target] } }],
  } as CodingControlState;
  const committed: unknown[] = [];
  const result = { task_id: "task", status: "completed", summary: "done", changed_files: [], verification: [],
    artifacts: [], open_questions: [] };
  const rt = {
    get state() { return state; }, extensions: [],
    kernel: { actors: { entries: vi.fn(async () => ({ entries: [{ kind: "coding.subagent_result", data: result }] })) } },
    parkForActors: vi.fn(async (options) => {
      expect(options.messageCorrelations).toEqual({ child: "task" });
      state = options.patch.controlState;
      return status === "ready" ? { status, cp_seq: 1, correlation_id: "int_call",
        results: [{ child_actor_id: "child", status: "PARKED", cp_seq: 1 }] }
        : status === "parked" ? { status, cp_seq: 1, terminated: false }
          : { status, cp_seq: 1, next_messages: [] };
    }),
    commit: vi.fn(async (patch) => { state = patch.controlState; committed.push(...patch.appendEntries); }),
  } as unknown as RuntimeHandle<CodingControlState>;
  const outcome = await runCodingToolQueue(rt, { assistantEntryId: "assistant", registry: { get: () => waitAgentTool } });
  expect(outcome).toBe(status === "ready" ? "done" : status === "parked" ? "parked" : "yield");
  if (status === "ready") {
    expect(state.turnStatus).toBe("executing_tools");
    expect(state.pendingToolCalls).toEqual([]);
    expect(committed).toContainEqual(expect.objectContaining({ kind: "conversation.tool_result", data: expect.objectContaining({
      output: { results: [{ child_actor_id: "child", ...result, role: "explorer", mode: "one_shot" }] },
    }) }));
  } else {
    expect(state.turnStatus).toBe("waiting_for_actors");
    expect(state.pendingToolCalls).toHaveLength(1);
  }
});

it("acks a durable child receipt without starting another user turn", async () => {
  const commit = vi.fn(async () => {});
  const actor = createCodingActor();
  const rt = { state: { pendingTrap: null }, commit } as unknown as RuntimeHandle<CodingControlState>;
  await actor.onMessage({ seq: 7, priority: "normal", sender: { kind: "actor", id: "child" },
    payload: { kind: "coding.subagent_result" } } as ChannelMessage, rt);
  expect(commit).toHaveBeenCalledOnce();
  expect(commit).toHaveBeenCalledWith({ ackedSeqs: [7] });
});
