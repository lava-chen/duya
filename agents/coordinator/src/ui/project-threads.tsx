import React from "react";
import { Icon } from "@duya/ui/primitives";
import type { CoordinatorSessionProjection, CoordinatorAgentView } from "../presentation.js";
import type { ProjectPullGate } from "./project-pull-gate.js";
import { jobLabel } from "./project-activity.js";
import styles from "./coordinator.module.css";

type Translate = (en: string, zh: string) => string;
type Trap = CoordinatorSessionProjection["pendingTraps"][number];

function threadRow(agent: CoordinatorAgentView, status: string, approval: Trap | undefined, t: Translate, pr?: ProjectPullGate) {
  const jobs = [...(agent.jobs ?? [])].sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  const running = jobs.find(job => job.status === "running");
  const review = jobs.find(job => job.status === "reported" || job.status === "verified");
  const stopped = status === "FAILED" || status === "TERMINATED" || Boolean(agent.stallReason);
  const working = !stopped && (status === "ACTIVE" || status === "CREATED" || Boolean(running || agent.activeJobsCount));
  const latest = jobs[0];
  const attention = Boolean(approval || agent.stallReason || status === "FAILED");
  const group = attention ? "waiting" : working ? "working" : pr?.kind === "landing" ? "landing" : pr?.kind === "review" ? "pr-review"
    : review?.status === "verified" ? "review"
    : latest?.status === "closed" && jobs.every(job => ["closed", "cancelled", "failed"].includes(job.status))
      ? "resolved" : "idle";
  const detail = approval ? t("Approval required", "需要批准")
    : agent.stallReason || (status === "FAILED" ? t("Failed", "执行失败")
    : working ? running?.goal || (status === "CREATED" ? t("Starting", "启动中") : t("Working", "工作中"))
    : pr ? `${pr.repo} #${pr.number}`
    : review ? (review.status === "reported" ? t("Awaiting Coordinator verification", "待 Coordinator 核验")
      : t("Receipt checked by Coordinator", "Coordinator 已核对回执")) + " · " + review.goal
    : status === "TERMINATED" ? t("Stopped", "已停止")
    : latest ? [jobLabel(latest.status, t), latest.summary || latest.goal].filter(Boolean).join(" · ")
    : t("No active task", "暂无执行中的任务"));
  return { agent, group, detail };
}

export function ProjectThreads({ agents, suggestions = [], busy, decide, traps, question, approval, open, query = "", statusOf, t, pullOf }: {
  agents: CoordinatorAgentView[];
  suggestions?: CoordinatorSessionProjection["suggestedThreads"];
  busy?: boolean;
  decide?: (id: string, action: "start" | "dismiss") => void;
  traps: Trap[];
  question: React.ReactNode;
  query?: string;
  approval: (trap: Trap) => React.ReactNode;
  open: (id: string) => void;
  statusOf: (agent: CoordinatorAgentView) => string;
  pullOf?: (actorId: string) => ProjectPullGate | undefined;
  t: Translate;
}) {
  const needle = query.toLocaleLowerCase();
  const allRows = agents.map(agent => threadRow(agent, statusOf(agent), traps.find(trap => trap.actor_id === agent.id), t, pullOf?.(agent.id)));
  const matches = (row: typeof allRows[number]) => [row.agent.label, row.detail, ...(row.agent.jobs ?? []).map(job => job.goal)]
    .some(value => value.toLocaleLowerCase().includes(needle));
  // Search does not hide questions or permission requests.
  const rows = allRows.filter(row => row.group === "waiting" || matches(row));
  // Project and descendant traps without an exact thread owner remain actionable at project level.
  const unbound = traps.filter(trap => !agents.some(agent => agent.id === trap.actor_id));
  const pending = suggestions.filter(item => [item.title, item.prompt].some(value => value.toLocaleLowerCase().includes(needle)));
  return <>{needle && !pending.length && !allRows.some(matches) && <p className={styles.panelSection}>{t("No matching threads", "没有匹配的线程")}</p>}{([
    ["pr-review", t("Ready for PR review", "待审阅 PR")],
    ["waiting", t("Waiting on you", "等你处理")],
    ["review", t("Ready for acceptance", "待验收")],
    ["working", t("Working", "工作中")],
    ["landing", t("Landing", "等待合并")],
    ["idle", t("Idle", "空闲")],
    ["resolved", t("Resolved", "已结束")],
  ] as const).map(([key, title]) => {
    const members = rows.filter(row => row.group === key);
    const showProject = key === "waiting" && (question || unbound.length > 0);
    if (!members.length && !showProject) return null;
    return <details key={key} open className={styles.threadGroup} data-group={key}>
      <summary>
        <span>{title}</span>
        <span>· {members.length + (showProject ? unbound.length + Number(Boolean(question)) : 0)}</span>
        <Icon name="chevron" size="sm" />
      </summary>
      {showProject && <>{unbound.map(approval)}{question}</>}
      {members.map(({agent, detail}) => <React.Fragment key={agent.id}>
        <button type="button" className={styles.threadRow} onClick={() => open(agent.id)}
          title={agent.label + " · " + detail} aria-label={t(`Conversation with ${agent.label}`, `与 ${agent.label} 的对话`)}>
          <svg className={styles.threadIndicator} aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor">
            <circle cx="8" cy="8" r="5.5" strokeDasharray={key === "waiting" ? undefined : "1 3.32"} strokeWidth="1.6" />
            {key === "waiting" && <path d="M8 5v6a3 3 0 0 0 0-6" fill="currentColor" stroke="none" />}
            {key === "working" && <path d="M8 2.5a5.5 5.5 0 0 1 0 11" strokeWidth="1.6" strokeLinecap="round" />}
          </svg>
          <strong>{agent.label}</strong>
          <span>{detail}</span>
        </button>
        {key === "waiting" && traps.filter(trap => trap.actor_id === agent.id).map(approval)}
      </React.Fragment>)}
    </details>;
  })}
  {pending.length > 0 && decide && <details open className={styles.threadGroup} data-group="suggested">
    <summary><span>{t("Suggested threads", "建议线程")}</span><span>· {pending.length}</span><Icon name="chevron" size="sm" /></summary>
    {pending.map(item => <article key={item.id} className={styles.task}>
      <strong>{item.title}</strong>
      <p style={{ whiteSpace: "pre-wrap" }}>{item.prompt}</p>
      <div className={styles.actions}>
        <button type="button" disabled={busy} onClick={() => decide(item.id, "start")}>{t("Start read-only", "只读启动")}</button>
        <button type="button" disabled={busy} onClick={() => decide(item.id, "dismiss")}>{t("Dismiss", "忽略")}</button>
      </div>
    </article>)}
  </details>}</>;
}
