import React, { useId, useRef, useState } from "react";
import { Icon, IconButton } from "@duya/ui/primitives";
import type { CodingInboxItem } from "../../../protocol";
import type { SessionProjection } from "../../../presentation/projection";
import { BACKGROUND_TASKS_PANEL } from "../../extensions/panel-ids";
import type { UiExtension } from "../../extensions/types";
import { useUiLocale } from "../../workbench/runtime/locale";
import styles from "./inbox.module.css";

const INBOX_KIND = "coding.inbox.item";
const STATUS = ["running", "succeeded", "failed", "cancelled", "unknown", "timed_out"] as const;
type Status = CodingInboxItem["status"];
type InboxItem = Omit<CodingInboxItem, "kind">;

const enStatus: Record<Status, string> = { running: "Running", succeeded: "Succeeded", failed: "Failed", cancelled: "Cancelled", unknown: "Unknown", timed_out: "Timed out" };
const zhStatus: Record<Status, string> = { running: "运行中", succeeded: "已完成", failed: "失败", cancelled: "已取消", unknown: "状态未知", timed_out: "已超时" };
const inboxTitle = (locale: string) => locale.toLowerCase().startsWith("zh") ? "后台任务" : "Background tasks";

export function inboxItems(projection: SessionProjection | null): InboxItem[] {
  if (!projection) return [];
  const items = new Map<string, InboxItem>();
  for (const entry of projection.entries) {
    if (entry.kind !== INBOX_KIND || entry.actor_id !== projection.actorId) continue;
    const data = entry.data as Partial<InboxItem> & { kind?: string } | null;
    if (data?.kind !== INBOX_KIND || typeof data.id !== "string" || !data.id || typeof data.label !== "string"
      || (data.source !== "bash" && data.source !== "subagent") || !STATUS.includes(data.status as Status)
      || typeof data.atMs !== "number" || !Number.isFinite(data.atMs) || Math.abs(data.atMs) > 8.64e15) continue;
    const previous = items.get(data.id);
    if (previous && previous.status !== "running" && data.status === "running") {
      if (!previous.command && typeof data.command === "string") items.set(data.id, { ...previous, command: data.command });
      continue;
    }
    items.set(data.id, { id: data.id, label: data.label, source: data.source, status: data.status as Status,
      atMs: data.atMs, command: typeof data.command === "string" ? data.command : previous?.command,
      durationMs: typeof data.durationMs === "number" && Number.isFinite(data.durationMs) && data.durationMs >= 0 ? data.durationMs : undefined,
      detail: typeof data.detail === "string" ? data.detail : undefined });
  }
  const sessionEnded = projection.status === "TERMINATED" || projection.status === "FAILED";
  return [...items.values()]
    .map(item => sessionEnded && item.status === "running" ? { ...item, status: "unknown" as const } : item)
    .sort((a, b) => b.atMs - a.atMs);
}

function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return seconds < 60 ? (ms < 1000 ? `${Math.round(ms)} ms` : `${seconds}s`)
    : seconds < 3600 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s`
    : `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

function InboxPanel({ projection }: { projection: SessionProjection | null }) {
  const locale = useUiLocale();
  const zh = locale.toLowerCase().startsWith("zh");
  const [activeId, setActiveId] = useState<string>();
  const listId = useId();
  const listRef = useRef<HTMLElement>(null);
  const items = inboxItems(projection);
  const running = items.filter(item => item.status === "running");
  const finished = items.filter(item => item.status !== "running");
  const selected = items.find(item => item.id === activeId);
  const timestamp = new Intl.DateTimeFormat(zh ? "zh-CN" : "en", { dateStyle: "medium", timeStyle: "short" });
  const statusText = (item: InboxItem) => (zh ? zhStatus : enStatus)[item.status];
  const meta = (item: InboxItem) => item.status === "succeeded" && item.durationMs !== undefined ? formatDuration(item.durationMs) : statusText(item);
  const detail = (item: InboxItem) => {
    const date = new Date(item.atMs);
    return <div className={styles.details}>
      <time dateTime={date.toISOString()}>{timestamp.format(date)}</time>
      {item.command && <div><span>{zh ? "命令" : "Command"}</span><pre>{item.command}</pre></div>}
      {item.detail && <div><span>{item.source === "bash" ? (zh ? "输出" : "Output") : (zh ? "结果" : "Result")}</span><pre>{item.detail}</pre></div>}
      {!item.command && !item.detail && <p>{zh ? "暂无可显示的详情。" : "No additional details."}</p>}
    </div>;
  };
  const row = (item: InboxItem, disclosure: "chevron" | "chevronDown") => <>
    <Icon name={disclosure} size="sm" />
    <span className={styles.itemLabel} title={item.command || item.label}>{item.command?.split("\n")[0] || item.label}</span>
    <span className={styles.status} data-status={item.status} aria-label={statusText(item)}>{meta(item)}</span>
  </>;
  const group = (title: string, entries: InboxItem[]) => entries.length > 0 && <section className={styles.group}>
    <h3>{title} <small>{entries.length}</small></h3>
    <ul className={styles.items}>{entries.map(item => <li key={item.id} className={styles.item}>
      {item.source === "bash" ? <details>
        <summary className={styles.row}>{row(item, "chevron")}</summary>
        {detail(item)}
      </details> : <button type="button" className={styles.row} id={`${listId}-${item.id}`} onClick={() => setActiveId(item.id)}>{row(item, "chevron")}</button>}
    </li>)}</ul>
  </section>;
  return <section aria-label={inboxTitle(locale)} className={styles.inbox} ref={listRef}>
    {selected ? <div>
      <div className={styles.detailHeader}><IconButton icon="back" autoFocus label={zh ? "返回任务" : "Back to tasks"}
        onClick={() => {
          const previous = `${listId}-${selected.id}`;
          setActiveId(undefined);
          requestAnimationFrame(() => listRef.current?.ownerDocument.getElementById(previous)?.focus());
        }} /><strong>{selected.label}</strong><span className={styles.status} data-status={selected.status}>{meta(selected)}</span></div>
      {detail(selected)}
    </div> : <>
      {group(zh ? "运行中" : "Running", running)}
      {group(zh ? "已结束" : "Finished", finished)}
      {!items.length && <p className={styles.empty} role="status">{zh ? "暂无后台任务" : "No background tasks yet."}</p>}
    </>}
  </section>;
}

export function createInboxUiExtension(): UiExtension {
  return { name: "builtin.ui.inbox", register(api) {
    api.registerPanelPage?.({ id: BACKGROUND_TASKS_PANEL, title: "Background tasks", localizeTitle: inboxTitle, icon: "backgroundTasks",
      render: (_tab, ctx) => <InboxPanel key={ctx.activeActorId} projection={ctx.activeProjection} /> });
    api.registerRailAction?.({ id: BACKGROUND_TASKS_PANEL, label: "Background tasks", localizeLabel: inboxTitle, pageId: BACKGROUND_TASKS_PANEL, icon: "backgroundTasks",
      badge: ctx => {
        const count = inboxItems(ctx.activeProjection).length;
        return count ? <span>{count > 99 ? "99+" : count}</span> : null;
      } });
  } };
}
