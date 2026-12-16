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
});
