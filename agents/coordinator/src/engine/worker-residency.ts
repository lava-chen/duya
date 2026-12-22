import type { ProjectAgent, ProjectJobRecord } from "./project-store.js";

export type WorkerEvictionPolicy = "standard" | "preserve_session_state";

export type WorkerEvictionOptions = {
  policy?: WorkerEvictionPolicy;
  hasPendingTrap?: boolean;
  hasRunningProcess?: boolean;
  hasUnreadMail?: boolean;
};

export type WorkerEvictionCheck = {
  safe: boolean;
  reasons: string[];
};

export type SelectEvictableWorkersOptions = {
  policy?: WorkerEvictionPolicy;
  limit?: number;
  inspect?: (agent: ProjectAgent) => Omit<WorkerEvictionOptions, "policy">;
};

export function evaluateWorkerEvictionSafety(
  agent: ProjectAgent,
  options?: WorkerEvictionOptions,
): WorkerEvictionCheck {
  const reasons: string[] = [];
  const jobs: ProjectJobRecord[] = Object.values(agent.jobs ?? {});

  if (agent.archived === true) {
    reasons.push("already_archived");
  }
  if (agent.status === "ACTIVE") {
    reasons.push("agent_active");
  }
  if ((agent.activeJobIds?.length ?? 0) > 0) {
    reasons.push("active_jobs");
  }
  if (jobs.some((job) => job.status === "running")) {
    reasons.push("running_job");
  }
  if (options?.hasPendingTrap) {
    reasons.push("pending_trap");
  }
  if (options?.hasRunningProcess) {
    reasons.push("running_process");
  }
  if (options?.hasUnreadMail) {
    reasons.push("unread_mail");
  }

  // Only block on unclosed/unapplied state when the caller needs to preserve
  // session state across eviction; standard eviction allows reclaiming idle
  // workers whose results are already persisted or awaiting coordinator review.
  if (options?.policy === "preserve_session_state") {
    if (jobs.some((job) => job.status === "reported")) {
      reasons.push("unclosed_reported_job");
    }
    if (jobs.some((job) => job.status === "verified")) {
      reasons.push("unclosed_verified_job");
    }
    if (agent.worktree && !agent.worktreeCleaned && !agent.worktreeApplied) {
      reasons.push("unapplied_worktree");
    }
  }

  return {
    safe: reasons.length === 0,
    reasons,
  };
}

function activityTimestamp(agent: ProjectAgent): number {
  return agent.lastActivityAtMs ?? agent.startedAtMs ?? 0;
}

export function selectEvictableIdleWorkers(
  agents: readonly ProjectAgent[],
  options?: SelectEvictableWorkersOptions,
): ProjectAgent[] {
  const policy = options?.policy;
  const inspect = options?.inspect;

  const candidates = agents
    .filter((agent) => {
      const runtimeState = inspect ? inspect(agent) : undefined;
      return evaluateWorkerEvictionSafety(agent, {
        policy,
        ...runtimeState,
      }).safe;
    })
    .sort((a, b) => activityTimestamp(a) - activityTimestamp(b));

  if (options?.limit !== undefined) {
    // Clamp to zero so non-positive limits return empty instead of slicing from the end.
    return candidates.slice(0, Math.max(0, options.limit));
  }

  return candidates;
}

/**
 * Restores unread messages from an evicted worker ahead of newer arrivals so
 * causal ordering is preserved without mutating either array.
 */
export function prependEvictedMessages<T>(
  queue: readonly T[],
  evicted: readonly T[],
): T[] {
  return [...evicted, ...queue];
}
