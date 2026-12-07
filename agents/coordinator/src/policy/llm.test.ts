import { describe, expect, it, vi } from "vitest";
import type { JsonValue } from "@duya-ai/protocol";
import { type LlmPolicyOptions, LlmPolicy } from "./llm.js";
import { createProjectControlState } from "../state.js";

function makeMockKernel(responses: Array<string | Error>) {
  const calls: Array<{ resource: string; action: string; args: JsonValue }> = [];
  let idx = 0;
  return {
    calls,
    kernel: {
      invoke: async (resource: string, action: string, args: JsonValue) => {
        calls.push({ resource, action, args });
        const next = responses[idx++];
        if (next instanceof Error) throw next;
        return {
          call_id: `c_${idx}`,
          effect_status: "settled" as const,
          output: {
            content: [{ type: "text", text: next ?? "" }],
            stopReason: "end_turn",
            usage: { inputTokens: 10, outputTokens: 10 },
            model: "mock-llm",
          },
          usage: null,
          trap_id: null,
        };
      },
    },
  };
}

describe("LlmPolicy", () => {
  it("decomposes a natural-language project goal into parallel duya-coding tasks", async () => {
    const { kernel, calls } = makeMockKernel([
      JSON.stringify({
        actions: [
          {
            kind: "create_tasks",
            project_id: "p-llm",
            goal: "Add logger and metrics",
            tasks: [
              {
                id: "logger",
                title: "Add logger helper",
                prompt: "Create /workspace/src/logger.ts",
                worker_template: "duya-coding",
              },
              {
                id: "metrics",
                title: "Add metrics helper",
                prompt: "Create /workspace/src/metrics.ts",
                worker_template: "duya-coding",
              },
            ],
          },
          { kind: "reply_user", message: "Planned 2 parallel coding tasks." },
        ],
      }),
    ]);

    const policy = new LlmPolicy({ kernel, modelProfile: "default" });
    const actions = await policy.decide(null, "", {
      kind: "project.start",
      project_id: "p-llm",
      goal: "Add logger and metrics helpers in parallel",
      tasks: [],
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].resource).toBe("/models/default");
    expect(calls[0].action).toBe("complete");
    expect(actions[0].kind).toBe("init_project");
    if (actions[0].kind === "init_project") {
      expect(actions[0].tasks.map((t) => t.id)).toEqual(["logger", "metrics"]);
      expect(actions[0].tasks[0].worker_template).toBe("duya-coding");
    }
    expect(actions[1]).toEqual({ kind: "reply_user", message: "Planned 2 parallel coding tasks." });
  });

  it("retries with corrective schema feedback on invalid JSON and succeeds on retry", async () => {
    const { kernel, calls } = makeMockKernel([
      "not valid json at all",
      JSON.stringify({ actions: [{ kind: "invalid_kind" }] }),
      "```json\n" +
        JSON.stringify({
          actions: [{ kind: "ask_human", question: "Which logger library?", options: ["pino", "none"] }],
        }) +
        "\n```",
    ]);

    const policy = new LlmPolicy({ kernel, maxRetries: 2 });
    const state = createProjectControlState("p1", "Goal", []);
    const actions = await policy.decide(state, "", {
      kind: "project.message",
      text: "Add logging",
    });

    expect(calls).toHaveLength(3);
    expect(actions).toEqual([
      { kind: "ask_human", question: "Which logger library?", options: ["pino", "none"] },
    ]);
  });

  it("degrades safely to reply_user when retries are exhausted without crashing", async () => {
    const { kernel, calls } = makeMockKernel(["{broken", "{still broken", "{nope"]);
    const policy = new LlmPolicy({ kernel, maxRetries: 2 });
    const state = createProjectControlState("p1", "Goal", []);

    const actions = await policy.decide(state, "", {
      kind: "project.message",
      text: "Do something",
    });

    expect(calls).toHaveLength(3);
    expect(actions).toHaveLength(1);
    expect(actions[0].kind).toBe("reply_user");
    if (actions[0].kind === "reply_user") {
      expect(actions[0].message).toContain("Unable to plan next action after 3 model attempt(s)");
    }
  });

  it("reports one attempt for a rejected model request and does not force sampling options", async () => {
    const invoke = vi.fn<LlmPolicyOptions["kernel"]["invoke"]>().mockRejectedValue(new Error("Model upstream HTTP 400"));
    const policy = new LlmPolicy({ kernel: { invoke }, maxRetries: 2 });
    const actions = await policy.decide(null, "", {
      kind: "project.start", project_id: "demo", goal: "Plan work", tasks: [],
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0]?.[2]).not.toHaveProperty("temperature");
    expect(actions[0]).toMatchObject({
      kind: "reply_user",
      message: expect.stringContaining("after 1 model attempt(s)"),
    });
  });

  it("reports task completion and distills shared memory notes via update_memory", async () => {
    const { kernel } = makeMockKernel([
      JSON.stringify({
        actions: [
          { kind: "reply_user", message: "logger task finished and verified in isolated worktree." },
          { kind: "update_memory", notes: ["Logging helper lives at src/logger.ts"] },
        ],
      }),
    ]);

    const policy = new LlmPolicy({ kernel });
    const state = createProjectControlState("p1", "Goal", [
      { id: "logger", title: "Add logger", worker_template: "duya-coding" },
    ]);
    const actions = await policy.decide(state, "", {
      kind: "task.result",
      project_id: "p1",
      task_id: "logger",
      attempt: 1,
      status: "completed",
      summary: "Created src/logger.ts",
    });

    expect(actions).toEqual([
      { kind: "reply_user", message: "logger task finished and verified in isolated worktree." },
      { kind: "update_memory", notes: ["Logging helper lives at src/logger.ts"] },
    ]);
  });

  it("always applies human project.resolve deterministically without calling the model", async () => {
    const { kernel, calls } = makeMockKernel([]);
    const policy = new LlmPolicy({ kernel });
    const state = createProjectControlState("p1", "Goal", [
      { id: "t1", title: "T1", actions: [] },
    ]);

    const actions = await policy.decide(state, "", {
      kind: "project.resolve",
      task_id: "t1",
      decision: "accept_existing",
      note: "verified",
    });

    expect(calls).toHaveLength(0);
    expect(actions[0]).toMatchObject({
      kind: "resolve_task",
      task_id: "t1",
      decision: "accept_existing",
    });
  });
});
