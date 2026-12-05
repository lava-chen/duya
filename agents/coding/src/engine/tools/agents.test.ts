import { expect, it, vi } from "vitest";
import type { ToolInvokeContext } from "../shared.js";
import { sendInputTool, waitAgentTool } from "./agents.js";

function fixture() {
  const send = vi.fn(async () => ({}));
  const list = vi.fn(async () => [{ child_actor_id: "child", status: "PARKED" }]);
  const ctx = {
    idempotencyKey: "tool:parent:send",
    controlState: { childAgents: { child: { mode: "reusable", role: "explorer", taskId: "current" } } },
    kernel: { actors: { list, send } },
  } as unknown as ToolInvokeContext;
  return { ctx, list, send };
}

it("does not suspend on a foreign or never-issued task correlation", async () => {
  const { ctx } = fixture();
  for (const targets of [
    [{ child_actor_id: "child", task_id: "wrong" }],
    [{ child_actor_id: "other", task_id: "current" }],
  ]) {
    expect(await waitAgentTool.execute({ mode: "all", targets }, ctx)).toMatchObject({
      kind: "done", ok: false,
    });
  }
  expect(await waitAgentTool.execute({ mode: "any", targets: [{ child_actor_id: "child", task_id: "current" }] }, ctx))
    .toMatchObject({ kind: "suspend", reason: "waiting_for_actors" });
});

it("sends a bounded reusable task with the same structured result contract and stable correlation", async () => {
  const { ctx, send } = fixture();
  expect(await sendInputTool.execute({ child_actor_id: "child", prompt: "x".repeat(32001) }, ctx))
    .toMatchObject({ kind: "done", ok: false });
  expect(send).not.toHaveBeenCalled();
  const input = { child_actor_id: "child", prompt: "Review the example" };
  const first = await sendInputTool.execute(input, ctx);
  expect(first).toMatchObject({ kind: "done", ok: true, output: { child_actor_id: "child", task_id: expect.any(String) } });
  expect(await sendInputTool.execute(input, ctx)).toEqual(first);
  expect(send).toHaveBeenCalledWith({
    target_actor_id: "child", idempotency_key: ctx.idempotencyKey,
    correlation_id: expect.stringMatching(/^task_/),
    payload: {
      kind: "user_msg",
      content: [{ type: "text", text: expect.stringContaining("summary, changed_files, verification, artifacts, and open_questions") }],
      delegation: { task_id: expect.stringMatching(/^task_/), mode: "reusable" },
    },
  });
  expect(send.mock.calls[0]).toEqual(send.mock.calls[1]);
});
