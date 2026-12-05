import { expect, it } from "vitest";
import { projectSubagentTasks } from "./subagents.js";
import type { SessionProjection } from "./projection.js";

function entry(actor_id: string, entry_seq: number, toolName: string, output: unknown) {
  return { actor_id, entry_seq, kind: "conversation.tool_result", data: { toolName, ok: true, output } };
}
function projection(entries: unknown[] = []) {
  return { actorId: "root", actorTree: { nodes: {
    root: { children: ["child", "other"] },
    child: { actor: { status: "PARKED", metadata: { role: "explorer", mode: "reusable", task_id: "one" } } },
    other: { actor: { status: "ACTIVE", metadata: { role: "worker", mode: "one_shot", task_id: "job" } } },
  } }, entries } as unknown as SessionProjection;
}
it("joins direct child status with the latest matching structured result only", () => {
  const input = projection([
    entry("root", 3, "wait_agent", { results: [
      { child_actor_id: "child", task_id: "one", status: "completed", summary: "old" },
      { child_actor_id: "child", task_id: "two", status: "failed", summary: "new", changed_files: ["src/main.ts"], verification: ["Test failed"] },
    ] }),
    entry("root", 1, "send_input", { child_actor_id: "child", task_id: "two" }),
    entry("different", 5, "wait_agent", { results: [{ child_actor_id: "child", task_id: "two", status: "completed", summary: "wrong actor" }] }),
    entry("root", 4, "wait_agent", { results: [{ child_actor_id: "child", task_id: "two", summary: "unverified" }] }),
  ]);
  expect(projectSubagentTasks(input)).toEqual([
    { actorId: "child", role: "explorer", mode: "reusable", taskId: "two", status: "PARKED", state: "failed",
      report: { status: "failed", summary: "new", changedFiles: ["src/main.ts"], verification: ["Test failed"], artifacts: [], openQuestions: [] } },
    { actorId: "other", role: "worker", mode: "one_shot", taskId: "job", status: "ACTIVE", state: "running", report: null },
  ]);
});
it("does not mistake a parked actor or previous reusable result for current completion", () => {
  const input = projection([
    entry("root", 1, "wait_agent", { results: [{ child_actor_id: "child", task_id: "one", status: "completed", summary: "old" }] }),
    entry("root", 2, "send_input", { child_actor_id: "child", task_id: "two" }),
  ]);
  expect(projectSubagentTasks(input)[0]).toMatchObject({ state: "waiting", report: null });
});
