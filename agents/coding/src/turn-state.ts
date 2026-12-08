import type { CodingControlState, CodingTurnStateEntry, TurnStatus } from "./protocol.js";

const terminal = new Set<TurnStatus>(["completed", "cancelled", "failed"]);
const statuses = new Set<TurnStatus>([
  "idle", "streaming", "executing_tools", "waiting_for_actors",
  "waiting_for_interaction", "waiting_for_approval", "completed", "cancelled", "failed",
]);
const transitions: Record<Exclude<TurnStatus, "idle" | "completed" | "cancelled" | "failed">, ReadonlySet<TurnStatus>> = {
  streaming: new Set(["streaming", "executing_tools", "completed", "cancelled", "failed"]),
  executing_tools: new Set(["executing_tools", "streaming", "waiting_for_actors", "waiting_for_interaction", "waiting_for_approval", "completed", "cancelled", "failed"]),
  waiting_for_actors: new Set(["waiting_for_actors", "streaming", "executing_tools", "cancelled", "failed"]),
  waiting_for_interaction: new Set(["waiting_for_interaction", "streaming", "executing_tools", "cancelled", "failed"]),
  waiting_for_approval: new Set(["waiting_for_approval", "streaming", "executing_tools", "cancelled", "failed"]),
};

export function isTurnActive(status: TurnStatus): boolean {
  return status !== "idle" && !terminal.has(status);
}

export function isCodingTurnState(value: unknown): value is CodingTurnStateEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return entry.kind === "coding.turn_state" &&
    (typeof entry.turnId === "string" || entry.turnId === null) &&
    typeof entry.status === "string" && statuses.has(entry.status as TurnStatus) &&
    (entry.status === "idle" ? entry.turnId === null : typeof entry.turnId === "string" && entry.turnId.length > 0);
}

/** State and entry must be committed in the same Kernel checkpoint. */
export function turnTransition(state: CodingControlState, turnId: string, status: Exclude<TurnStatus, "idle">) {
  if (!turnId) throw new Error("A turn transition requires a turn id");
  if (state.turnId === turnId && state.turnStatus && terminal.has(state.turnStatus)) {
    throw new Error("A terminal turn cannot transition again");
  }
  if (state.turnId === turnId && state.turnStatus && state.turnStatus !== "idle" &&
      !terminal.has(state.turnStatus) && !transitions[state.turnStatus as keyof typeof transitions].has(status)) {
    throw new Error(`Invalid turn transition: ${state.turnStatus} -> ${status}`);
  }
  if (state.turnId && state.turnId !== turnId && state.turnStatus && isTurnActive(state.turnStatus)) {
    throw new Error("An active turn must terminate before a new turn starts");
  }
  const data: CodingTurnStateEntry = { kind: "coding.turn_state", turnId, status };
  return { controlState: { ...state, turnId, turnStatus: status }, entry: { kind: data.kind, data } };
}
