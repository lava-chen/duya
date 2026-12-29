import { describe, expect, it } from "vitest";
import type { ProjectAgent, ProjectJobRecord } from "./project-store.js";
import {
  evaluateWorkerEvictionSafety,
  prependEvictedMessages,
  selectEvictableIdleWorkers,
} from "./worker-residency.js";

function makeJob(
  jobId: string,
  status: ProjectJobRecord["status"],
): ProjectJobRecord {
  return {
    jobId,
    goal: `Goal for ${jobId}`,
    status,
    startedAtMs: 1_000,
    updatedAtMs: 2_000,
  };
}

function makeAgent(overrides: Partial<ProjectAgent> = {}): ProjectAgent {
  return {
    id: "worker-1",
    label: "Worker 1",
    harness: "duya",
    mode: "worker",
    status: "IDLE",
    ...overrides,
  };
}

describe("evaluateWorkerEvictionSafety", () => {
  it("allows evicting a clean idle worker", () => {
    const agent = makeAgent({
      jobs: {
        j1: makeJob("j1", "closed"),
      },
      worktree: "/tmp/wt-1",
      worktreeApplied: true,
    });

    expect(evaluateWorkerEvictionSafety(agent)).toEqual({
      safe: true,
      reasons: [],
    });
    expect(
      evaluateWorkerEvictionSafety(agent, { policy: "preserve_session_state" }),
    ).toEqual({
      safe: true,
      reasons: [],
    });
  });

  it("blocks on all unconditional safety violations", () => {
    const agent = makeAgent({
      archived: true,
      status: "ACTIVE",
      activeJobIds: ["j1"],
      jobs: {
        j1: makeJob("j1", "running"),
      },
    });

    expect(
      evaluateWorkerEvictionSafety(agent, {
        hasPendingTrap: true,
        hasRunningProcess: true,
        hasUnreadMail: true,
      }),
    ).toEqual({
      safe: false,
      reasons: [
        "already_archived",
        "agent_active",
        "active_jobs",
        "running_job",
        "pending_trap",
        "running_process",
        "unread_mail",
      ],
    });
  });

  it("ignores unclosed results and unapplied worktree under standard policy", () => {
    const agent = makeAgent({
      worktree: "/tmp/wt-1",
      jobs: {
        j1: makeJob("j1", "reported"),
        j2: makeJob("j2", "verified"),
      },
    });

    expect(evaluateWorkerEvictionSafety(agent, { policy: "standard" })).toEqual({
      safe: true,
      reasons: [],
    });
  });

  it("blocks unclosed reported/verified jobs and unapplied worktree under preserve_session_state", () => {
    const agent = makeAgent({
      worktree: "/tmp/wt-1",
      worktreeCleaned: false,
      worktreeApplied: false,
      jobs: {
        j1: makeJob("j1", "reported"),
        j2: makeJob("j2", "reported"),
        j3: makeJob("j3", "verified"),
      },
    });

    expect(
      evaluateWorkerEvictionSafety(agent, { policy: "preserve_session_state" }),
    ).toEqual({
      safe: false,
      reasons: [
        "unclosed_reported_job",
        "unclosed_verified_job",
        "unapplied_worktree",
      ],
    });
  });

  it("allows worktree when either worktreeCleaned or worktreeApplied is true", () => {
    const cleaned = makeAgent({ worktree: "/tmp/wt-1", worktreeCleaned: true });
    const applied = makeAgent({ worktree: "/tmp/wt-2", worktreeApplied: true });

    expect(
      evaluateWorkerEvictionSafety(cleaned, { policy: "preserve_session_state" }),
    ).toEqual({ safe: true, reasons: [] });
    expect(
      evaluateWorkerEvictionSafety(applied, { policy: "preserve_session_state" }),
    ).toEqual({ safe: true, reasons: [] });
  });
});

describe("selectEvictableIdleWorkers", () => {
  it("filters unsafe workers and sorts oldest activity first without mutating input", () => {
    const agents: ProjectAgent[] = [
      makeAgent({ id: "newer", lastActivityAtMs: 300, startedAtMs: 100 }),
      makeAgent({ id: "active", status: "ACTIVE", lastActivityAtMs: 10 }),
      makeAgent({ id: "fallback-started", startedAtMs: 150 }),
      makeAgent({ id: "zero-default" }),
      makeAgent({ id: "oldest", lastActivityAtMs: 50 }),
      makeAgent({ id: "unread", lastActivityAtMs: 20 }),
      makeAgent({ id: "reported", lastActivityAtMs: 75, jobs: { j1: makeJob("j1", "reported") } }),
    ];
    const snapshot = agents.map((a) => a.id);

    const selected = selectEvictableIdleWorkers(agents, {
      policy: "preserve_session_state",
      inspect: (agent) => ({ hasUnreadMail: agent.id === "unread" }),
    });

    expect(selected.map((a) => a.id)).toEqual([
      "zero-default",
      "oldest",
      "fallback-started",
      "newer",
    ]);
    expect(agents.map((a) => a.id)).toEqual(snapshot);
  });

  it("respects limit bounds including zero and negative values", () => {
    const agents: ProjectAgent[] = [
      makeAgent({ id: "a", lastActivityAtMs: 30 }),
      makeAgent({ id: "b", lastActivityAtMs: 10 }),
      makeAgent({ id: "c", lastActivityAtMs: 20 }),
    ];

    expect(selectEvictableIdleWorkers(agents, { limit: 2 }).map((a) => a.id)).toEqual([
      "b",
      "c",
    ]);
    expect(selectEvictableIdleWorkers(agents, { limit: 0 })).toEqual([]);
    expect(selectEvictableIdleWorkers(agents, { limit: -1 })).toEqual([]);
  });
});

describe("prependEvictedMessages", () => {
  it("places evicted messages ahead of newer arrivals without mutating inputs", () => {
    const queue = ["new-1", "new-2"];
    const evicted = ["old-1", "old-2"];

    const merged = prependEvictedMessages(queue, evicted);

    expect(merged).toEqual(["old-1", "old-2", "new-1", "new-2"]);
    expect(queue).toEqual(["new-1", "new-2"]);
    expect(evicted).toEqual(["old-1", "old-2"]);
  });
});
