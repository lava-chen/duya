import React, { useRef, useState } from "react";
import { Icon } from "@duya/ui/primitives";
import { subagentReportGroups, type SubagentTaskView, type SubagentTaskState } from "../presentation/subagents.js";
import styles from "./subagent-task-card.module.css";
import { SubagentNameLink } from "./subagent-name-link";

const en: Record<SubagentTaskState, string> = {
  running: "Running", waiting: "Waiting", completed: "Reported", failed: "Failed",
  cancelled: "Cancelled", budget_exhausted: "Budget exhausted", ended: "Ended",
};
const zh: Record<SubagentTaskState, string> = {
  running: "运行中", waiting: "等待中", completed: "已回报", failed: "失败",
  cancelled: "已取消", budget_exhausted: "预算耗尽", ended: "已结束",
};

export const subagentStatusLabel = (state: SubagentTaskState, chinese: boolean) => (chinese ? zh : en)[state];

export function SubagentTaskCard({ task, chinese, openSession, legacySummary, inConversation, incoming }: {
  task: SubagentTaskView; chinese: boolean; inConversation?: boolean; incoming?: boolean; openSession?: (actorId: string) => void | Promise<void>; legacySummary?: string;
}) {
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string>();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const report = task.report;
  const summary = (report?.summary ?? legacySummary)?.trim();
  const failed = task.state === "failed";
  const effectUncertain = summary?.includes("effect is UNKNOWN and must be reconciled via resolve_effect");
  const synopsis = failed
    ? effectUncertain
      ? (chinese ? "上一步结果未确认" : "Last action’s outcome unconfirmed")
      : (chinese ? "任务未完成" : "Task did not finish")
    : summary ?? task.taskBrief;
  const detailsLabel = chinese ? "任务详情" : "Task details";
  const groups = report ? subagentReportGroups(report).filter(group => group.values.length > 0) : [];
  const open = async () => {
    if (!openSession || opening) return;
    setOpening(true);
    setError(undefined);
    try { await openSession(task.actorId); }
    catch (error) {
      setError(error instanceof Error ? error.message : String(error));
      if (detailsRef.current) detailsRef.current.open = true;
    }
    finally { setOpening(false); }
  };
  const name = task.name ?? task.role;
  const Card = inConversation ? "article" : "li";
  return <Card className={styles.card} data-duya-subagent-report={inConversation || undefined}>
    <div className={styles.row}>
      <span className={styles.mark}><Icon name="branch" size="sm" /></span>
      <strong title={name}>{incoming ? (chinese ? "来自 " : "From ") : null}{openSession
        ? <SubagentNameLink name={name} chinese={chinese} open={() => void open()} />
        : name}</strong>
      <span className={styles.status} data-state={task.state}>{subagentStatusLabel(task.state, chinese)}</span>
    </div>
    <details ref={detailsRef} className={styles.report} onToggle={event => setDetailsOpen(event.currentTarget.open)}>
      <summary>
        <span className={styles.preview}>{detailsOpen ? detailsLabel : synopsis ?? detailsLabel}</span>
        <Icon name="chevron" size="sm" />
      </summary>
      <div className={styles.detailBody}>
        <span className={styles.mode}>{task.mode === "reusable" ? (chinese ? "可复用" : "Reusable") : (chinese ? "一次性" : "One-shot")}</span>
        {task.taskBrief && <p className={styles.brief}>{task.taskBrief}</p>}
        {error && <p role="alert" className={styles.error}>{error}</p>}
        {summary && summary !== task.taskBrief && <p className={styles.diagnostic}>{summary}</p>}
        {groups.length > 0 && <dl>{groups.map(group => <div className={styles.reportSection} key={group.key}>
          <dt>{chinese ? group.zh : group.en}</dt>
          <dd><ul>{group.values.map((value, index) => <li key={index}>{value}</li>)}</ul></dd>
        </div>)}</dl>}
      </div>
    </details>
  </Card>;
}
