import React, { useState } from "react";
import { Icon, IconButton } from "@duya/ui/primitives";
import { subagentReportGroups, type SubagentTaskView, type SubagentTaskState } from "../../../presentation/subagents.js";
import styles from "./subagent-tasks.module.css";

const en: Record<SubagentTaskState, string> = {
  running: "Running", waiting: "Waiting", completed: "Done", failed: "Failed",
  cancelled: "Cancelled", budget_exhausted: "Budget exhausted", ended: "Ended",
};
const zh: Record<SubagentTaskState, string> = {
  running: "运行中", waiting: "等待中", completed: "已完成", failed: "失败",
  cancelled: "已取消", budget_exhausted: "预算耗尽", ended: "已结束",
};

export function SubagentTasks({ tasks, chinese, openSession }: {
  tasks: readonly SubagentTaskView[];
  chinese: boolean;
  openSession?: (actorId: string) => void | Promise<void>;
}) {
  if (!tasks.length) return null;
  return <section className={styles.tasks} aria-label={chinese ? "子 Agent 任务" : "Subagent tasks"}>
    <h2>{chinese ? "子 Agent 任务" : "Subagent tasks"} <small>{tasks.length}</small></h2>
    <ul className={styles.list}>{tasks.map(task => <TaskCard key={`${task.actorId}:${task.taskId ?? ""}`}
      task={task} chinese={chinese} openSession={openSession} />)}</ul>
  </section>;
}

function TaskCard({ task, chinese, openSession }: {
  task: SubagentTaskView; chinese: boolean; openSession?: (actorId: string) => void | Promise<void>;
}) {
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string>();
  const report = task.report;
  const groups = report && subagentReportGroups(report).filter(group => group.values.length > 0);
  const open = async () => {
    if (!openSession || opening) return;
    setOpening(true);
    setError(undefined);
    try { await openSession(task.actorId); }
    catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    finally { setOpening(false); }
  };
  return <li className={styles.card}>
    <div className={styles.row}>
      <Icon name="branch" size="sm" />
      <strong>{task.role}</strong>
      <span className={styles.mode}>{task.mode === "reusable" ? (chinese ? "可复用" : "Reusable") : (chinese ? "一次性" : "One-shot")}</span>
      <span className={styles.status} data-state={task.state}>{(chinese ? zh : en)[task.state]}</span>
      {openSession && <IconButton icon="arrowRight" disabled={opening}
        label={chinese ? `查看 ${task.role} 子会话` : `Open ${task.role} child session`}
        onClick={() => void open()} />}
    </div>
    {error && <p role="alert" className={styles.error}>{error}</p>}
    {report?.summary && <p className={styles.summary}>{report.summary}</p>}
    {groups && groups.length > 0 && <details className={styles.report}>
      <summary>{chinese ? "结果详情" : "Result details"}</summary>
      <dl>{groups.map(group => <React.Fragment key={group.key}>
        <dt>{chinese ? group.zh : group.en}</dt>
        <dd><ul>{group.values.map((value, index) => <li key={index}>{value}</li>)}</ul></dd>
      </React.Fragment>)}</dl>
    </details>}
  </li>;
}
