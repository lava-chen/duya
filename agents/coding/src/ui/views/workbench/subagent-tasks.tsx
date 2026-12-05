import React from "react";
import type { SubagentTaskView } from "../../../presentation/subagents.js";
import { SubagentTaskCard } from "../../subagent-task-card";
import styles from "../../subagent-task-card.module.css";

export function SubagentTasks({ tasks, chinese, openSession }: {
  tasks: readonly SubagentTaskView[];
  chinese: boolean;
  openSession?: (actorId: string) => void | Promise<void>;
}) {
  if (!tasks.length) return null;
  return <section className={styles.tasks} aria-label={chinese ? "子 Agent 任务" : "Subagent tasks"}>
    <h2>{chinese ? "子 Agent 任务" : "Subagent tasks"} <small>{tasks.length}</small></h2>
    <ul className={styles.list}>{tasks.map(task => <SubagentTaskCard key={`${task.actorId}:${task.taskId ?? ""}`}
      task={task} chinese={chinese} openSession={openSession} />)}</ul>
  </section>;
}
