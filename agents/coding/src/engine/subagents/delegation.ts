import type { CodingControlState } from "../../protocol.js";
import type { RuntimeHandle } from "../shared.js";
import type { CapabilityGrant, GrantSpec, JsonValue } from "@duya-ai/protocol";
import { findSubagentResult, type SubagentResult } from "./results.js";
import { buildRoleGrants, type RolePolicy } from "./roles.js";

export interface DelegatedTask {
  parentActorId: string;
  taskId: string;
  mode: "one_shot" | "reusable";
}

/** Receipt authority is restricted to the actual parent, never a wildcard. */
export function buildDelegatedGrants(
  role: RolePolicy,
  parentGrants: readonly CapabilityGrant[],
  parentActorId: string,
): GrantSpec[] {
  if (!parentActorId || parentActorId.includes("/")) throw new Error("Invalid parent actor id");
  const receiptPolicy: RolePolicy = {
    readOnlyWorkspace: role.readOnlyWorkspace,
    rules: [...role.rules, { resource: `/actors/${parentActorId}`, actions: ["send"] }],
  };
  const grants = buildRoleGrants(receiptPolicy, parentGrants);
  if (!grants.some((grant) => grant.resource_pattern === `/actors/${parentActorId}` &&
      grant.actions.includes("send") && grant.policy === "allow")) {
    throw new Error("Parent lacks authority to delegate a receipt channel");
  }
  return grants;
}

/** Commit the result before sending a replay-safe receipt to the supervising actor. */
export async function publishDelegatedResult(
  rt: RuntimeHandle<CodingControlState>,
  task: DelegatedTask,
  result: SubagentResult,
): Promise<void> {
  if (result.task_id !== task.taskId) throw new Error("Result task does not match delegation");
  const existing = findSubagentResult(await rt.readEntries({ limit: 100 }), task.taskId);
  const committed = existing ?? result;
  if (!existing) {
    await rt.commit({ appendEntries: [{ kind: "coding.subagent_result", data: committed }] });
  }
  await rt.kernel.actors.send({
    target_actor_id: task.parentActorId,
    idempotency_key: `subagent-result:${task.taskId}`,
    correlation_id: task.taskId,
    payload: { kind: "coding.subagent_result", result: committed as unknown as JsonValue },
  });
}
