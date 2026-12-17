import React from "react";
import { Icon } from "../primitives/icon";

export type TaskChecklistStatus = "pending" | "in_progress" | "completed" | "cancelled";
export type TaskChecklistItem = Readonly<{ content: string; status: TaskChecklistStatus }>;

const icons = { pending: "circle", completed: "circleCheck", cancelled: "circleMinus" } as const;

export function TaskChecklist({ items, label, statusLabels, widgetKey }: {
  items: readonly TaskChecklistItem[];
  label: string;
  statusLabels: Readonly<Record<TaskChecklistStatus, string>>;
  widgetKey?: string;
}) {
  if (!items.length) return null;
  return <ul className="duya-task-checklist" aria-label={label} role="list" data-duya-widget={widgetKey}>
    {items.map(({ content, status }, index) => <li key={index} data-status={status}>
      <span className="duya-task-checklist-marker" role="img" aria-label={statusLabels[status]}>
        {status === "in_progress"
          ? <span className="duya-task-checklist-dots" aria-hidden="true"><i /><i /><i /><i /></span>
          : <Icon name={icons[status]} size="sm" />}
      </span>
      <span>{content}</span>
    </li>)}
  </ul>;
}
