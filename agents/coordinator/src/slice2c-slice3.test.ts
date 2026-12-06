import { describe, expect, it } from "vitest";
import {
  CliWorkerAdapter,
  CodingAgentWorkerAdapter,
  appendConversationTurn,
  computeProjectPhase,
  createProjectControlState,
  markTaskSpawning,
  runVerificationGate,
  worktreeVirtualPath,
} from "./index.js";

describe("Slice 2C & Slice 3: command_exit_zero, retry feedback, multi-turn state, and CliWorkerAdapter", () => {
  it("runs command_exit_zero inside task.worktree_path and captures stderr on failure", async () => {
    const wt = worktreeVirtualPath("cmd-check", 1);
    let state = createProjectControlState("p1", "Cmd verify", [
      {
        id: "cmd-check",
        title: "Run test command",
        verify_rules: [
          { kind: "command_exit_zero", program: "/usr/bin/env", args: ["node", "-e", "process.exit(0)"] },
        ],
      },
    ]);
    state = markTaskSpawning(state, "cmd-check", {}, wt);

    const invokedCwds: string[] = [];
    const okKernel = {
      invoke: async (_res: string, _act: string, args: unknown) => {
        invokedCwds.push((args as { cwd: string }).cwd);
        return {
          call_id: "c1",
          effect_status: "settled" as const,
          output: { exit_code: 0, stdout: "ok", stderr: "" },
          usage: null,
          trap_id: null,
        };
      },
    };
    const mockFs = {
      stat: async () => ({ exists: false, kind: null, size: null, mtimeMs: null, etag: null }),
      readText: async () => null,
    };

    const ok = await runVerificationGate(mockFs, state.tasks["cmd-check"], [], okKernel);
    expect(ok.ok).toBe(true);
    expect(invokedCwds).toEqual([wt]);

    const failKernel = {
      invoke: async () => ({
        call_id: "c2",
        effect_status: "settled" as const,
        output: { exit_code: 1, stdout: "", stderr: "TypeError: expected 1 to be 2" },
        usage: null,
        trap_id: null,
      }),
    };
    const fail = await runVerificationGate(mockFs, state.tasks["cmd-check"], [], failKernel);
    expect(fail.ok).toBe(false);
    expect(fail.failures[0]).toContain("TypeError: expected 1 to be 2");
  });

  it("injects previous verification failure into CodingAgentWorkerAdapter prompt on retry", () => {
    const adapter = new CodingAgentWorkerAdapter();
    const state = createProjectControlState("p1", "Retry", [
      { id: "fix", title: "Fix bug", prompt: "Fix src/app.ts", worker_template: "duya-coding" },
    ]);
    state.tasks.fix.active_attempt = 2;
    state.tasks.fix.last_error = "command_exit_zero failed: assertion error";

    const req = adapter.buildSpawnRequest({
      coordinatorActorId: "act_coord",
      projectId: "p1",
      task: state.tasks.fix,
      worktreePath: worktreeVirtualPath("fix", 2),
      parentGrants: [],
    });
    const text = (((req.initial_message as Record<string, unknown>).content as Array<{ text: string }>)[0]).text;
    expect(text).toContain("Previous attempt (#1) failed verification");
    expect(text).toContain("assertion error");
  });

  it("builds isolated worktree spawn requests for duya-cli-worker", () => {
    const adapter = new CliWorkerAdapter();
    expect(adapter.requiresWorktree).toBe(true);
    const state = createProjectControlState("p1", "CLI worker", [
      {
        id: "cli-1",
        title: "Run external CLI",
        worker_template: "duya-cli-worker",
        actions: [
          { kind: "run_cli", op: "gen", program: "/usr/bin/env", args: ["node", "-v"] },
        ],
      },
    ]);
    const wt = worktreeVirtualPath("cli-1", 1);
    const req = adapter.buildSpawnRequest({
      coordinatorActorId: "act_coord",
      projectId: "p1",
      task: state.tasks["cli-1"],
      worktreePath: wt,
      parentGrants: [],
    });
    expect(req.harness_template).toBe("duya-cli-worker");
    expect(req.mounts[0].from_parent_path).toBe(wt);
    expect(req.grants.some((g) => g.resource_pattern === "/process")).toBe(true);
  });

  it("maintains bounded recent_turns ring buffer and transitions phase to waiting_human on pending_human_question", () => {
    let state = createProjectControlState("p1", "Chat", []);
    for (let i = 1; i <= 15; i += 1) {
      state = appendConversationTurn(state, i % 2 === 0 ? "coordinator" : "human", `turn-${i}`);
    }
    expect(state.recent_turns).toHaveLength(12);
    expect(state.recent_turns?.[0].text).toBe("turn-4");

    state.pending_human_question = { question: "Use ESM or CJS?", options: ["ESM", "CJS"] };
    expect(computeProjectPhase(state)).toBe("waiting_human");
  });
});
