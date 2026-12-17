import React from "react";
import { Button } from "@duya/ui/primitives";
import type { CoordinatorJobView, CoordinatorSessionProjection } from "../presentation.js";
import styles from "./coordinator.module.css";

type Translate = (en: string, cn: string) => string;

export function jobLabel(status: CoordinatorJobView["status"], t: Translate) {
  return {
    running: t("Running", "执行中"), reported: t("Awaiting verification", "待核验"),
    verified: t("Receipt checked", "已核对回执"), closed: t("Accepted", "已验收"),
    failed: t("Failed or rejected", "失败或被拒绝"), cancelled: t("Cancelled", "已取消"),
  }[status];
}

export function projectActivity(project: CoordinatorSessionProjection, t: Translate) {
  const workers = Object.values(project.agents).filter(agent => !agent.archived);
  const jobs = workers.flatMap(agent => agent.jobs ?? []);
  const tasks = Object.values(project.tasks);
  const running = tasks.find(task => task.status === "running" || task.status === "in_progress");
  const blocked = tasks.find(task => task.status === "blocked" || task.status === "failed");
  const pending = project.pendingTraps.length;
  if (pending) return { attention: true, label: t(`${pending} pending approval`, `${pending} 待审批`) };
  // Questions stay in the transcript even after an answer. Only the live phase indicates a wait.
  if (project.phase === "waiting_human") return { attention: true, label: t("Waiting for input", "等你回复") };
  if (blocked) return { attention: true, label: t("Blocked or failed", "受阻或失败"), detail: blocked.title ?? blocked.id };
  const stalled = workers.find(agent => agent.stallReason || (project.actorTree?.nodes[agent.id]?.actor.status ?? agent.status) === "FAILED");
  if (stalled) return { attention: true, label: t("Needs attention", "需处理"), detail: stalled.label };
  const review = jobs.find(job => job.status === "reported") ?? jobs.find(job => job.status === "verified");
  if (review) return { label: jobLabel(review.status, t), detail: review.goal };
  const live = jobs.find(job => job.status === "running");
  if (live || running) return { label: t("Running", "执行中"), detail: live?.goal ?? running?.title ?? running?.id };
  const active = workers.find(agent => (project.actorTree?.nodes[agent.id]?.actor.status ?? agent.status) === "ACTIVE" || agent.activeJobsCount);
  if (active || project.phase === "active") return { label: t("Working", "工作中"), detail: active?.label };
  const latest = jobs.sort((a, b) => b.updatedAtMs - a.updatedAtMs)[0];
  if (latest) return { label: jobLabel(latest.status, t), detail: latest.goal };
  return { label: tasks.length ? t("Tasks", "任务") : t("Project details", "项目详情") };
}

export function JobDetails({ jobs, t, focusJob, summaryVisible = true, onAccept, busy }: {
  jobs?: readonly CoordinatorJobView[];
  t: Translate;
  focusJob?: { jobId: string };
  summaryVisible?: boolean;
  onAccept?: (jobId: string) => void;
  busy?: boolean;
}) {
  const target = React.useRef<HTMLDetailsElement>(null);
  React.useLayoutEffect(() => {
    const details = target.current;
    if (!details || !focusJob) return;
    details.open = true;
    const summary = details.querySelector("summary");
    summary?.focus({ preventScroll: true });
    summary?.scrollIntoView?.({ block: "nearest" });
  }, [focusJob]);
  if (!jobs?.length) return null;
  return <div className={styles.jobs}>
    {jobs.map(job => <details key={job.jobId} ref={focusJob?.jobId === job.jobId ? target : undefined} className={styles.job}>
      <summary>
        <span>{jobLabel(job.status, t)}</span>
        <strong title={job.goal}>{job.goal || job.jobId}</strong>
        {job.artifactEvidence && <span>{t(`${job.artifactEvidence.paths.length} found`, `核验时存在 ${job.artifactEvidence.paths.length} 个文件`)}</span>}
      </summary>
      {!focusJob && <p>{job.goal}</p>}
      {summaryVisible && job.summary && <p>{job.summary}</p>}
      {job.failureCode && <p>{job.failureCode}</p>}
      {job.closeNote && <p>{job.closeNote}</p>}
      {([
        [t("Open questions", "待解决问题"), job.openQuestions],
        [t("Acceptance criteria", "验收条件"), job.doneWhen],
        [t("Worker-reported checks", "Worker 报告的检查"), job.verification],
        [t("Files found at verification", "核验时存在的文件"), job.artifactEvidence?.paths ?? []],
        [t("Reported artifacts", "Worker 报告的产出"), job.artifacts],
        [t("Changed files", "改动文件"), job.changedFiles],
      ] as const).map(([title, rows]) => rows.length > 0 && <div key={title}>
        <strong>{title}</strong>
        <ul>{rows.map((row, index) => <li key={index}>{row}</li>)}</ul>
      </div>)}
      {job.reviewAgentId && <p>{t("Reviewer", "复核人")}: {job.reviewAgentId}</p>}
      {job.status === "verified" && onAccept && <div className={styles.actions}>
        <Button type="button" disabled={busy} onClick={() => onAccept(job.jobId)}>{t("Accept this result", "验收此结果")}</Button>
      </div>}
      {!focusJob && <code className={styles.panelMeta}>{job.jobId}</code>}
    </details>)}
  </div>;
}
