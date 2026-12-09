import { randomUUID } from "node:crypto";
import type { JsonValue } from "@duya-ai/protocol";
import type { CodingControlState } from "../../protocol.js";
import type { HarnessExtension, RuntimeHandle } from "./types.js";

const slot = "coding.goal";
const stateEntry = "coding.goal_state";
const turnEntry = "coding.goal_turn";
const report = "goal_report";
const maxTurns = 3;
const maxModelSteps = 8;
type Goal = {
  id: string;
  objective: string;
  status: "active" | "paused" | "blocked" | "limit" | "review";
  turns: number;
  lastTurn?: string;
  reason?: string;
};
type Runtime = RuntimeHandle<CodingControlState>;
function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function getGoal(state: CodingControlState): Goal | undefined {
  const goal = object(state.extensionState?.[slot]);
  return goal && typeof goal.objective === "string" && typeof goal.id === "string" &&
    typeof goal.turns === "number" && Number.isSafeInteger(goal.turns) && goal.turns >= 0 && goal.turns <= maxTurns && ["active", "paused", "blocked", "limit", "review"].includes(String(goal.status))
    ? goal as Goal : undefined;
}
function getPlanning(state: CodingControlState): boolean {
  return typeof object(state.extensionState?.["coding.plan"])?.epoch === "string";
}
const setGoal = (state: CodingControlState, goal: Goal | null): CodingControlState => ({
  ...state, extensionState: { ...state.extensionState, [slot]: goal as JsonValue },
});
const describeGoal = (goal: Goal | null) => ({
  kind: stateEntry, data: { kind: stateEntry, goal },
});
const store = (rt: Runtime, goal: Goal | null) =>
  rt.commit({ controlState: setGoal(rt.state, goal), appendEntries: [describeGoal(goal)] });

async function settledGoal(goal: Goal, rt: Runtime): Promise<Goal> {
  if (!goal.lastTurn || goal.status !== "active") return goal;
  if (rt.state.turnStatus !== "completed" || rt.state.turnId !== goal.lastTurn) {
    return { ...goal, status: "paused", reason: "The previous Goal turn was interrupted, failed, or replaced." };
  }
  const entries = await rt.readEntries();
  const start = entries.map(entry => entry.kind === turnEntry && object(entry.data)?.turnId === goal.lastTurn).lastIndexOf(true);
  const results = start < 0 ? [] : entries.slice(start + 1).filter(entry => entry.kind === "conversation.tool_result")
    .map(entry => object(entry.data)).filter(result => result?.ok === true);
  const outcome = results.find(result => result?.toolName === report);
  const proposed = object(outcome?.output);
  if (proposed?.status === "done" || proposed?.status === "blocked") {
    return { ...goal, status: proposed.status === "done" ? "review" : "blocked", reason: String(proposed.evidence) };
  }
  if (results.length === 0) {
    return { ...goal, status: "blocked", reason: "The previous turn produced no successful tool result." };
  }
  if (goal.turns >= maxTurns) {
    return { ...goal, status: "limit", reason: "The automatic turn budget is exhausted." };
  }
  return goal;
}

export function createGoalExtension(): HarnessExtension<CodingControlState> {
  return {
    name: slot,
    hooks: {
      hasIdleWork(state) { return getGoal(state)?.status === "active"; },
      async nextIdleTurn(rt, turnId) {
        const goal = getGoal(rt.state);
        if (!goal || goal.status !== "active") return;
        if (getPlanning(rt.state)) {
          await store(rt, { ...goal, status: "paused", reason: "Plan mode took precedence." });
          return;
        }
        const settled = await settledGoal(goal, rt);
        if (settled.status !== "active") {
          await store(rt, settled);
          return;
        }
        const claimed = { ...settled, turns: settled.turns + 1, lastTurn: turnId };
        return {
          state: setGoal(rt.state, claimed), maxModelSteps,
          entries: [{ kind: turnEntry, data: { kind: turnEntry, id: claimed.id, turnId, attempt: claimed.turns } }],
        };
      },
      async admitUserInput(_message, state) {
        const goal = getGoal(state);
        if (goal?.status !== "active") return;
        const paused: Goal = { ...goal, status: "paused", reason: "A new user turn took precedence." };
        return { state: setGoal(state, paused), entries: [describeGoal(paused)] };
      },
    },
    async contextSlots({ state }) {
      const goal = getGoal(state);
      if (!goal || goal.status !== "active" || state.activeTurnId !== goal.lastTurn) return {};
      return { dynamicTail: [
        `The Coding Harness started Goal turn ${goal.turns} of ${maxTurns}. User-approved objective: ${goal.objective}`,
        "Continue toward the objective with the smallest useful action. Report done only after collecting concrete verification evidence; report blocked when you cannot safely make progress. goal_report stops automatic continuation and does not certify success.",
      ] };
    },
    tools: [{
      definition: {
        name: report,
        description: "Stop the active automatic Goal loop and report verified evidence or a blocker for user review.",
        inputSchema: { type: "object", additionalProperties: false, required: ["status", "evidence"], properties: {
          status: { type: "string", enum: ["done", "blocked"] },
          evidence: { type: "string", minLength: 1, maxLength: 1200 },
        } },
      },
      async execute(input, ctx) {
        const state = ctx.controlState as CodingControlState | undefined;
        const goal = state && getGoal(state);
        const evidence = typeof input.evidence === "string" ? input.evidence.trim() : "";
        if (!state || !goal || goal.status !== "active" || goal.lastTurn !== state.activeTurnId || getPlanning(state) ||
            !["done", "blocked"].includes(String(input.status)) || !evidence || Buffer.byteLength(evidence) > 1200) {
          return { kind: "done", ok: false, output: null, error: "An active automatic Goal turn and concrete evidence are required" };
        }
        return { kind: "done", ok: true, output: { status: input.status, evidence } };
      },
    }],
    commands: [{
      name: "goal",
      description: "Run a bounded goal, or inspect, pause, resume, or clear it",
      argument: "[<objective>|status|pause|resume|clear]",
      async execute(argument, rt, message) {
        if (message.sender.kind !== "client") throw new Error("Only a client can control a Goal");
        const action = argument.trim();
        const goal = getGoal(rt.state);
        if (!action || action === "status") {
          if (!goal) return "No active Goal.";
          const settled = await settledGoal(goal, rt);
          if (settled !== goal) await store(rt, settled);
          return `Goal: ${settled.status} (${settled.turns}/${maxTurns})\n${settled.objective}${settled.reason ? `\n${settled.reason}` : ""}`;
        }
        if (action === "clear") { await store(rt, null); return "Goal cleared."; }
        if (action === "pause") {
          if (!goal) throw new Error("No Goal to pause");
          await store(rt, { ...goal, status: "paused", reason: "Paused by user." });
          return "Goal paused.";
        }
        if (getPlanning(rt.state)) throw new Error("Goal cannot start while Plan mode is active");
        if (action === "resume") {
          if (!goal) throw new Error("No Goal to resume");
          if (goal.turns >= maxTurns) throw new Error("Goal turn budget is exhausted; start a new Goal to authorize more work");
          await store(rt, { id: goal.id, objective: goal.objective, turns: goal.turns, status: "active" });
          return "Goal resumed.";
        }
        if (Buffer.byteLength(action) > 1800) throw new Error("Goal objective exceeds 1800 bytes");
        await store(rt, { id: randomUUID(), objective: action, turns: 0, status: "active" });
        return `Goal started (up to ${maxTurns} automatic turns).`;
      },
    }],
  };
}
