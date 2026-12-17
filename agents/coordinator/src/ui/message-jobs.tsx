import React from "react";
import { Icon } from "@duya/ui/primitives";
import type { CoordinatorAgentView, CoordinatorJobView, CoordinatorSessionProjection } from "../presentation.js";
import { jobLabel } from "./project-activity.js";
import styles from "./coordinator.module.css";

type MessageJob = { agent: CoordinatorAgentView; job: CoordinatorJobView };

// The inbox sequence identifies the request. Journal sequence numbers identify
// rendered messages only; neither proximity nor matching text establishes cause.
export function jobsByMessage(project: CoordinatorSessionProjection) {
  const rows = new Map<number, MessageJob[]>();
  const targets = new Map<number, number>();
  for (const user of project.userMessages) {
    if (user.sourceMessageSeq !== undefined) targets.set(user.sourceMessageSeq, user.seq);
  }
  const anchored = new Set<number>();
  for (const reply of project.replies) {
    const key = reply.sourceMessageSeq;
    if (key === undefined || !targets.has(key) || anchored.has(key) || reply.seq <= targets.get(key)!) continue;
    // The first explicit reply remains the anchor even if more progress arrives.
    targets.set(key, reply.seq);
    anchored.add(key);
  }
  for (const agent of Object.values(project.agents)) {
    const seen = new Set<string>();
    for (const job of agent.jobs ?? []) {
      if (job.sourceMessageSeq === undefined || seen.has(job.jobId)) continue;
      const seq = targets.get(job.sourceMessageSeq);
      if (seq === undefined) continue;
      seen.add(job.jobId);
      const list = rows.get(seq) ?? [];
      list.push({ agent, job });
      rows.set(seq, list);
    }
  }
  return rows;
}

export function MessageJobs({ rows, anchor, t, onOpen }: {
  rows: readonly MessageJob[];
  anchor: "user" | "reply";
  t: (en: string, zh: string) => string;
  onOpen: (agentId: string, jobId: string) => void;
}) {
  const grouped = rows.length > 1;
  return <ul className={styles.messageJobs} data-anchor={anchor} data-grouped={grouped || undefined} aria-label={t("Delegated work", "委派任务")}>
    {rows.map(({ agent, job }) => <li key={JSON.stringify([agent.id, job.jobId])}>
      <button type="button" className={styles.messageJob} data-status={job.status}
        aria-label={[job.goal || agent.label, job.goal && job.goal !== agent.label && agent.label, jobLabel(job.status, t)].filter(Boolean).join(" ")}
        onClick={() => onOpen(agent.id, job.jobId)}>
        {(!grouped || job.status === "closed") && <Icon name={job.status === "closed" ? "check" : "computer"} size="sm" />}
        <span className={styles.jobGoal} title={job.goal}>{job.goal || agent.label}</span>
        {!grouped && job.goal && job.goal !== agent.label && <span className={styles.jobOwner}>{agent.label}</span>}
        {job.status === "running"
          ? <span aria-hidden="true" className={styles.runningDots} title={jobLabel(job.status, t)}><i /><i /><i /><i /></span>
          : <span className={styles.jobState}>{jobLabel(job.status, t)}</span>}
      </button>
    </li>)}
  </ul>;
}
