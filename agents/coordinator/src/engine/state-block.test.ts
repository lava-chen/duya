import { describe, expect, it } from "vitest";
import { restoreProject } from "./project-store.js";
import { buildCoordinatorStateBlock, detectStalledAgents } from "./state-block.js";

describe("state-block", () => {
  it("omits empty sections on clean idle projects", () => {
    const project = restoreProject(null, "root");
    expect(buildCoordinatorStateBlock(project)).toEqual([]);
  });

  it("surfaces traps, stalled agents, active constraints, and unclosed reports in priority order", () => {
    const now = 1_000_000;
    const project = restoreProject(null, "root");
    project.defaultWorkerModelProfile = "flash-worker";
    project.constraints = {
      schemaVersion: 1,
      entries: [
        { key: "ro", scope: "project", text: "Do not edit migrations.", revision: 1, expiresAt: now + 60_000 },
        { key: "old", scope: "project", text: "Expired rule", revision: 2, expiresAt: now - 1 },
      ],
    };
    project.agents.push({
      id: "w1",
      label: "Researcher",
      harness: "duya-coding",
      mode: "worker",
      status: "ACTIVE",
      modelProfile: "flash-worker",
      startedAtMs: now - 400_000,
      lastActivityAtMs: now - 400_000,
      activeJobIds: ["job:1"],
      jobs: {
        "job:2": {
          jobId: "job:2",
          goal: "Check API",
          status: "reported",
          startedAtMs: now - 500_000,
          updatedAtMs: now - 10_000,
        },
      },
    });
    detectStalledAgents(project, now, 300_000);
    expect(project.agents[0]?.stallReason).toContain("silent_for_");

    const blocks = buildCoordinatorStateBlock(project, {
      trapsCount: 1,
      nowMs: now,
      roundReminder: "Consider delegating.",
    });
    expect(blocks).toHaveLength(1);
    const text = blocks[0]!;
    expect(text).toContain("[attention] pending_approvals=1");
    expect(text).toContain("stalled:w1(Researcher)");
    expect(text).toContain("unclosed_reports=w1/job:2");
    expect(text).toContain("Do not edit migrations.");
    expect(text).not.toContain("Expired rule");
    expect(text).toContain("default_worker_model=flash-worker");
    expect(text).toContain("[dispatch_budget] Consider delegating.");
  });

  it("renders trimmed budgetNotice right after attention and omits blank values", () => {
    const project = restoreProject(null, "root");
    expect(buildCoordinatorStateBlock(project, { budgetNotice: "   " })).toEqual([]);

    const blocks = buildCoordinatorStateBlock(project, {
      trapsCount: 2,
      budgetNotice: "  80% of turn budget used  ",
    });
    expect(blocks).toHaveLength(1);
    const lines = blocks[0]!.split("\n");
    const attentionIndex = lines.indexOf("[attention] pending_approvals=2");
    expect(attentionIndex).toBeGreaterThan(-1);
    expect(lines[attentionIndex + 1]).toBe("[budget] 80% of turn budget used");
  });

  it("renders optional progress_guard, task_audit, and recovery_audit notices and omits blank ones", () => {
    const project = restoreProject(null, "root");
    expect(
      buildCoordinatorStateBlock(project, {
        progressNudge: "  ",
        taskReminder: "\t",
        auditNotice: "",
      }),
    ).toEqual([]);

    const blocks = buildCoordinatorStateBlock(project, {
      trapsCount: 1,
      budgetNotice: "Budget tight",
      auditNotice: "  Recovered 1 pending job  ",
      progressNudge: "  No progress in 3 rounds  ",
      taskReminder: "  Update stale task t2  ",
    });
    const text = blocks[0]!;
    expect(text).toContain("[recovery_audit] Recovered 1 pending job");
    expect(text).toContain("[progress_guard] No progress in 3 rounds");
    expect(text).toContain("[task_audit] Update stale task t2");
    const lines = text.split("\n");
    expect(lines.indexOf("[budget] Budget tight")).toBeLessThan(
      lines.indexOf("[recovery_audit] Recovered 1 pending job"),
    );
  });

  it("injects [tasks] projection when non-terminal tasks exist and omits when empty", () => {
    const project = restoreProject(null, "root");
    project.tasks.push({
      id: "t1",
      title: "Implement folding",
      description: "",
      status: "in_progress",
      priority: "high",
      agentIds: ["w1"],
      notes: [],
      references: [],
      dependsOn: [],
    });
    project.agents.push({
      id: "w1",
      label: "Coder",
      harness: "duya-coding",
      mode: "worker",
      status: "PARKED",
    });

    const text = buildCoordinatorStateBlock(project)[0]!;
    expect(text).toContain("[tasks] open=0 in_progress=1 blocked=0 done=0");
    expect(text).toContain("- stale_linked: t1 (Implement folding) settled=w1");
  });

  it("includes slot counts in [agents] header and folds excess idle agents while keeping hot agents expanded", () => {
    const now = 500_000;
    const project = restoreProject(null, "root");
    project.maxConcurrentAgents = 5;
    project.agents.push(
      { id: "a-active", label: "Active", harness: "duya-coding", mode: "worker", status: "ACTIVE", startedAtMs: now - 10_000 },
      { id: "a-failed", label: "Failed", harness: "duya-coding", mode: "worker", status: "FAILED", startedAtMs: now - 20_000 },
      { id: "a-stalled", label: "Stalled", harness: "duya-coding", mode: "worker", status: "PARKED", stallReason: "repeated_errors(2)" },
      {
        id: "a-reported",
        label: "Reported",
        harness: "duya-coding",
        mode: "worker",
        status: "READY",
        jobs: { j1: { jobId: "j1", goal: "g", status: "reported", startedAtMs: now - 30_000, updatedAtMs: now - 5_000 } },
      },
      { id: "i1", label: "Idle1", harness: "duya-coding", mode: "worker", status: "PARKED", lastActivityAtMs: now - 100_000 },
      { id: "i2", label: "Idle2", harness: "duya-coding", mode: "worker", status: "READY", lastActivityAtMs: now - 90_000 },
      { id: "i3", label: "Idle3", harness: "duya-coding", mode: "worker", status: "TERMINATED", lastActivityAtMs: now - 80_000 },
      { id: "i4", label: "Idle4", harness: "duya-coding", mode: "worker", status: "CANCELLED", lastActivityAtMs: now - 70_000 },
      { id: "i5", label: "Idle5", harness: "duya-coding", mode: "worker", status: "PARKED", lastActivityAtMs: now - 60_000 },
    );

    const text = buildCoordinatorStateBlock(project, {
      nowMs: now,
      maxExpandedIdleAgents: 2,
    })[0]!;

    expect(text).toContain("[agents] active_agents=9 slots=1/5 available=4");
    expect(text).toContain("- a-active (Active)");
    expect(text).toContain("- a-failed (Failed)");
    expect(text).toContain("- a-stalled (Stalled)");
    expect(text).toContain("- a-reported (Reported)");
    // Most recently active idle agents remain expanded.
    expect(text).toContain("- i5 (Idle5)");
    expect(text).toContain("- i4 (Idle4)");
    expect(text).not.toContain("- i1 (Idle1)");
    expect(text).not.toContain("- i2 (Idle2)");
    expect(text).not.toContain("- i3 (Idle3)");
    expect(text).toContain("- ... (+3 idle agents folded; use list_agents to inspect)");
  });

  it("includes slot counts when queue is non-empty even with zero active agents", () => {
    const project = restoreProject(null, "root");
    project.pendingQueue = [
      { key: "k1", name: "Queued", mode: "worker", prompt: "do work", enqueuedAtMs: 1 },
    ];
    const text = buildCoordinatorStateBlock(project)[0]!;
    expect(text).toContain("[agents] active_agents=0 slots=0/20 available=20 queued=1");
  });
});
