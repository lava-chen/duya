import { describe, expect, it } from "vitest";
import type { EffectIntentRecord, JsonValue } from "@duya-ai/protocol";
import { ScriptedPolicy } from "./policy/scripted.js";
import {
  renderContextMarkdown,
  renderDecisionsMarkdown,
  renderPlanMarkdown,
  renderStatusMarkdown,
} from "./projection.js";
import {
  COORDINATOR_PLAN_PATH,
  COORDINATOR_PROTOCOL_ID,
  effectKey,
  parseCoordinatorInboundMessage,
  projectionKey,
  receiptKey,
  sha256Hex,
  spawnKey,
  taskCorrelationId,
  waitCorrelationId,
  type WorkerTaskAssignment,
} from "./protocol.js";
import { reconcileCoordinatorEffects, reconcileWorkerEffects } from "./reconcile.js";
import {
  advanceWaveAfterWait,
  applyHumanResolution,
  applyTaskReceipt,
  applyVerificationOutcome,
  attachChildActorId,
  createProjectControlState,
  ensureActiveWait,
  findReadyTasks,
  markTaskSpawning,
} from "./state.js";
import { runVerificationGate } from "./verify.js";

function makeUnknownEffect(
  idempotency_key: string,
  resource: string,
  action: string,
): EffectIntentRecord {
  return {
    actor_id: "act_test",
    idempotency_key,
    intent_epoch: 1,
    attempt_count: 1,
    resource,
    action,
    side_effect: true,
    request_hash: "h",
    status: "UNKNOWN",
    retryable: false,
    reserved: { tokens_in: 0, tokens_out: 0, cost_micro_usd: 0, tool_calls: 0, wall_ms: 0 },
    result: null,
    error: null,
    usage: null,
    reconciled_by: null,
    created_at_ms: 1,
    settled_at_ms: null,
    reconciled_at_ms: null,
  };
}

describe("@duya/agent-coordinator core", () => {
  it("builds deterministic keyspace identifiers and validates inbound messages", () => {
    expect(spawnKey("proj1", "t1", 1)).toBe("spawn:proj1:t1:a1");
    expect(waitCorrelationId("proj1", 0)).toBe("wait:proj1:w0");
    expect(taskCorrelationId("t1", 2)).toBe("task:t1:a2");
    expect(receiptKey("proj1", "t1", 2)).toBe("receipt:proj1:t1:a2");
    expect(effectKey("proj1", "t1", 1, "create_pr")).toBe("effect:proj1:t1:a1:create_pr");
    expect(projectionKey("proj1", "plan.md", 3)).toBe("proj:proj1:plan.md:v3");

    const parsed = parseCoordinatorInboundMessage({
      kind: "project.start",
      project_id: "p1",
      goal: "Ship feature",
      tasks: [
        {
          id: "t1",
          title: "Write file",
          actions: [{ kind: "write_file", path: "/workspace/a.txt", content: "hello" }],
        },
      ],
    });
    expect(parsed.kind).toBe("project.start");
    expect(() => parseCoordinatorInboundMessage({ kind: "unknown" })).toThrow();
  });

  it("enforces DAG readiness ordering and reuses active_wait across restarts without bumping wave", () => {
    let state = createProjectControlState("proj", "Build DAG", [
      { id: "t2", title: "Second", depends_on: ["t1"], actions: [] },
      { id: "t1", title: "First", actions: [] },
    ]);

    expect(findReadyTasks(state).map((t) => t.id)).toEqual(["t1"]);
    state = markTaskSpawning(state, "t1", { idempotency_key: spawnKey("proj", "t1", 1) });
    state = attachChildActorId(state, "t1", "act_child_1");

    const firstWait = ensureActiveWait(state);
    expect(firstWait.wait?.correlation_id).toBe("wait:proj:w0");
    expect(firstWait.state.wave).toBe(0);

    // Simulate crash restart while waiting: ensureActiveWait MUST return exact same correlation_id.
    const restartedWait = ensureActiveWait(firstWait.state);
    expect(restartedWait.wait?.correlation_id).toBe("wait:proj:w0");
    expect(restartedWait.state.wave).toBe(0);

    // Only after state progress does wave advance.
    const advanced = advanceWaveAfterWait(restartedWait.state);
    expect(advanced.active_wait).toBeNull();
    expect(advanced.wave).toBe(1);
  });

  it("fences stale worker receipts, retries within max_attempts, and circuit-breaks to blocked", () => {
    let state = createProjectControlState("proj", "Fencing test", [
      { id: "t1", title: "Task 1", max_attempts: 2, actions: [] },
    ]);
    state = markTaskSpawning(state, "t1", {});
    state = attachChildActorId(state, "t1", "act_1");

    // Attempt 1 fails -> retries to attempt 2
    const fail1 = applyTaskReceipt(state, {
      kind: "task.result",
      project_id: "proj",
      task_id: "t1",
      attempt: 1,
      status: "failed",
      summary: "flaky error",
    });
    expect(fail1.ignored).toBe(false);
    expect(fail1.state.tasks.t1.active_attempt).toBe(2);
    expect(fail1.state.tasks.t1.status).toBe("pending");

    // Zombie worker from attempt 1 sends a late completed receipt -> MUST be ignored by Fencing
    const stale = applyTaskReceipt(fail1.state, {
      kind: "task.result",
      project_id: "proj",
      task_id: "t1",
      attempt: 1,
      status: "completed",
      summary: "late zombie receipt",
    });
    expect(stale.ignored).toBe(true);
    expect(stale.reason).toBe("stale_attempt");
    expect(stale.state.tasks.t1.status).toBe("pending");

    // Attempt 2 fails -> exceeds max_attempts -> circuit-breaks to blocked & waiting_human
    const fail2 = applyTaskReceipt(stale.state, {
      kind: "task.result",
      project_id: "proj",
      task_id: "t1",
      attempt: 2,
      status: "failed",
      summary: "persistent error",
    });
    expect(fail2.state.tasks.t1.status).toBe("blocked");
    expect(fail2.state.phase).toBe("waiting_human");
  });

  it("ScriptedPolicy produces deterministic actions for start, message, and resolve", () => {
    const policy = new ScriptedPolicy();
    const startActions = policy.decide(null, "", {
      kind: "project.start",
      project_id: "p1",
      goal: "Demo",
      tasks: [{ id: "t1", title: "T1", actions: [] }],
    });
    expect(startActions[0].kind).toBe("init_project");

    const state = createProjectControlState("p1", "Demo", [{ id: "t1", title: "T1", actions: [] }]);
    const msgActions = policy.decide(state, "", {
      kind: "project.message",
      add_tasks: [{ id: "t2", title: "T2", actions: [] }],
      add_memory_notes: ["Always run typecheck"],
    });
    expect(msgActions.map((a) => a.kind)).toEqual(["update_memory", "add_tasks"]);

    const resolveActions = policy.decide(state, "", {
      kind: "project.resolve",
      task_id: "t1",
      decision: "retry",
    });
    expect(resolveActions[0].kind).toBe("resolve_task");
  });

  it("deterministic verification gate validates sha256, substring, and path allowlist", async () => {
    const files = new Map<string, string>([
      ["/workspace/out/report.txt", "status=ok\ncount=1\n"],
    ]);
    const mockFs = {
      stat: async (path: string) => ({
        exists: files.has(path),
        kind: files.has(path) ? ("file" as const) : null,
        size: files.get(path)?.length ?? null,
        mtimeMs: null,
        etag: null,
      }),
      readText: async (path: string) => files.get(path) ?? null,
    };

    const state = createProjectControlState("p1", "Verify", [
      {
        id: "t1",
        title: "Write report",
        actions: [],
        verify_rules: [
          {
            kind: "file_sha256",
            path: "/workspace/out/report.txt",
            expected_sha256: sha256Hex("status=ok\ncount=1\n"),
          },
          {
            kind: "file_contains",
            path: "/workspace/out/report.txt",
            expected_substring: "count=1",
          },
          {
            kind: "path_allowlist",
            allowed_prefixes: ["/workspace/out/"],
          },
        ],
      },
    ]);

    const okRes = await runVerificationGate(mockFs, state.tasks.t1, ["/workspace/out/report.txt"]);
    expect(okRes.ok).toBe(true);
    expect(okRes.failures).toEqual([]);

    const badPathRes = await runVerificationGate(mockFs, state.tasks.t1, ["/workspace/secrets.env"]);
    expect(badPathRes.ok).toBe(false);
    expect(badPathRes.failures[0]).toContain("path_allowlist violation");

    const updated = applyVerificationOutcome(state, "t1", { ok: true, failures: [], summaryNote: "done" });
    expect(updated.tasks.t1.status).toBe("done");
    expect(updated.memory_notes).toContain("done");
  });

  it("reconciles Coordinator UNKNOWN projection effects cleanly", async () => {
    const state = createProjectControlState("p1", "Reconcile proj", []);
    const expectedPlan = renderPlanMarkdown(state);
    const files = new Map<string, string>([[COORDINATOR_PLAN_PATH, expectedPlan]]);
    const decisions: Array<{ idempotencyKey: string; resolution: string }> = [];

    const kernel = {
      bootstrap: async () => ({
        unresolved_effects: [
          makeUnknownEffect(projectionKey("p1", "plan.md", 1), "/fs", "write"),
          makeUnknownEffect(projectionKey("p1", "status.md", 1), "/fs", "write"),
        ],
      }),
      resolveEffect: async (input: { idempotencyKey: string; resolution: string }) => {
        decisions.push({ idempotencyKey: input.idempotencyKey, resolution: input.resolution });
        return makeUnknownEffect(input.idempotencyKey, "/fs", "write");
      },
    };
    const mockFs = {
      stat: async (path: string) => ({
        exists: files.has(path),
        kind: files.has(path) ? ("file" as const) : null,
        size: null,
        mtimeMs: null,
        etag: null,
      }),
      readText: async (path: string) => files.get(path) ?? null,
    };

    const res = await reconcileCoordinatorEffects(kernel as never, mockFs, state);
    expect(res).toEqual([
      { idempotency_key: projectionKey("p1", "plan.md", 1), resolution: "confirmed_settled" },
      { idempotency_key: projectionKey("p1", "status.md", 1), resolution: "confirmed_not_executed" },
    ]);
    expect(decisions).toHaveLength(2);
  });

  it("reconciles Worker UNKNOWN effects: confirmed_settled on match and Fail-Closed on hash conflict", async () => {
    const assignment: WorkerTaskAssignment = {
      kind: "task.assign",
      protocol: COORDINATOR_PROTOCOL_ID,
      project_id: "p1",
      task_id: "t1",
      attempt: 1,
      title: "Write file",
      parent_actor_id: "act_parent",
      correlation_id: "task:t1:a1",
      actions: [
        { kind: "write_file", op: "write_cfg", path: "/workspace/cfg.txt", content: "expected-bytes" },
      ],
    };
    const key = effectKey("p1", "t1", 1, "write_cfg");
    const decisions: Array<{ resolution: string; evidence: JsonValue }> = [];
    const makeKernel = () => ({
      bootstrap: async () => ({ unresolved_effects: [makeUnknownEffect(key, "/fs", "write")] }),
      resolveEffect: async (input: { resolution: string; evidence?: JsonValue | null }) => {
        decisions.push({ resolution: input.resolution, evidence: input.evidence ?? null });
        return makeUnknownEffect(key, "/fs", "write");
      },
      invoke: async () => ({ output: null }),
    });

    // Case 1: matching bytes -> confirmed_settled
    const settledReport = await reconcileWorkerEffects(
      makeKernel() as never,
      {
        stat: async () => ({ exists: true, kind: "file", size: 14, mtimeMs: null, etag: null }),
        readText: async () => "expected-bytes",
      },
      assignment,
    );
    expect(settledReport.conflict).toBeNull();
    expect(settledReport.settledActionIndexes.has(0)).toBe(true);
    expect(decisions[0].resolution).toBe("confirmed_settled");

    // Case 2: externally tampered bytes -> Fail-Closed conflict & abandoned
    decisions.length = 0;
    const conflictReport = await reconcileWorkerEffects(
      makeKernel() as never,
      {
        stat: async () => ({ exists: true, kind: "file", size: 14, mtimeMs: null, etag: null }),
        readText: async () => "TAMPERED-BY-EXTERNAL-SCRIPT",
      },
      assignment,
    );
    expect(conflictReport.conflict?.kind).toBe("hash_conflict");
    expect(conflictReport.settledActionIndexes.size).toBe(0);
    expect(decisions[0].resolution).toBe("abandoned");
  });

  it("renders human reconciliation evidence in status.md and unblocks on project.resolve", () => {
    let state = createProjectControlState("p1", "Conflict recovery", [
      { id: "t1", title: "Config", actions: [] },
    ], ["Use deterministic keys"]);
    state = applyTaskReceipt(state, {
      kind: "task.result",
      project_id: "p1",
      task_id: "t1",
      attempt: 1,
      status: "needs_human_reconcile",
      summary: "Hash conflict on /workspace/cfg.txt",
      evidence: { kind: "hash_conflict", path: "/workspace/cfg.txt" },
    }).state;

    expect(state.phase).toBe("waiting_human");
    const statusMd = renderStatusMarkdown(state);
    expect(statusMd).toContain("Needs Human Attention");
    expect(statusMd).toContain("hash_conflict");
    expect(renderContextMarkdown(state)).toContain("Use deterministic keys");

    const resolved = applyHumanResolution(state, {
      kind: "project.resolve",
      task_id: "t1",
      decision: "accept_existing",
      note: "Operator verified external edit",
    });
    expect(resolved.tasks.t1.status).toBe("done");
    expect(resolved.phase).toBe("idle");
    expect(renderDecisionsMarkdown(resolved)).toContain("[resolve:t1:accept_existing] Operator verified external edit");
  });
});
