import React, { useId, useRef, useState } from "react";
import { Icon, IconButton } from "@duya/ui/primitives";
import type { SessionProjection } from "../../../presentation/projection";
import { BACKGROUND_TASKS_PANEL } from "../../extensions/panel-ids";
import type { ProcessJobSession, UiExtension } from "../../extensions/types";
import { useUiLocale } from "../../workbench/runtime/locale";
import { inboxItems, processJobId, type InboxItem, type Status } from "../../workbench/runtime/inbox-items";
import { LiveJob } from "./live-job";
import styles from "./inbox.module.css";

const enStatus: Record<Status, string> = { running: "Running", succeeded: "Succeeded", failed: "Failed", cancelled: "Cancelled", unknown: "Unknown", timed_out: "Timed out" };
const zhStatus: Record<Status, string> = { running: "运行中", succeeded: "已完成", failed: "失败", cancelled: "已取消", unknown: "状态未知", timed_out: "已超时" };
const inboxTitle = (locale: string) => locale.toLowerCase().startsWith("zh") ? "后台任务" : "Background tasks";

function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return seconds < 60 ? (ms < 1000 ? `${Math.round(ms)} ms` : `${seconds}s`)
    : seconds < 3600 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s`
    : `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

function InboxPanel({ projection, processJobSession }: { projection: SessionProjection | null; processJobSession?: ProcessJobSession }) {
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
  const detail = (item: InboxItem, hasLiveLog = false) => {
    const date = new Date(item.atMs);
    return <div className={styles.details}>
      <time dateTime={date.toISOString()}>{timestamp.format(date)}</time>
      {item.command && <div><span>{zh ? "命令" : "Command"}</span><pre>{item.command}</pre></div>}
      {item.detail && !hasLiveLog && <div><span>{item.source === "bash" ? (zh ? "输出" : "Output") : (zh ? "结果" : "Result")}</span><pre>{item.detail}</pre></div>}
      {!hasLiveLog && !item.command && !item.detail && <p>{zh ? "暂无可显示的详情。" : "No additional details."}</p>}
    </div>;
  };
  const row = (item: InboxItem, disclosure: "chevron" | "chevronDown") => <>
    <Icon name={disclosure} size="sm" />
    <span className={styles.itemLabel} title={item.command || item.label}>{item.command?.split("\n")[0] || item.label}</span>
    <span className={styles.status} data-status={item.status} aria-label={statusText(item)}>{meta(item)}</span>
  </>;
  const groupTitle = (key: string, title: string, count: number) => count > 0 &&
    <li key={key} className={styles.groupHeading}><h3>{title} <small>{count}</small></h3></li>;
  const taskRow = (item: InboxItem) => <li key={`job:${item.id}`} className={styles.item}>
    {item.source === "bash" ? <BashDetails item={item} processJobSession={processJobSession} zh={zh}
      summary={row(item, "chevron")} detail={detail(item, Boolean(processJobSession?.processJobs && processJobId(item)))} />
      : <button type="button" className={styles.row} id={`${listId}-${item.id}`} onClick={() => setActiveId(item.id)}>{row(item, "chevron")}</button>}
  </li>;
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
      {items.length > 0 && <ul className={styles.items}>{[
        groupTitle("group:running", zh ? "运行中" : "Running", running.length),
        ...running.map(taskRow),
        groupTitle("group:finished", zh ? "已结束" : "Finished", finished.length),
        ...finished.map(taskRow),
      ]}</ul>}
      {!items.length && <p className={styles.empty} role="status">{zh ? "暂无后台任务" : "No background tasks yet."}</p>}
    </>}
  </section>;
}

export function createInboxUiExtension(): UiExtension {
  return { name: "builtin.ui.inbox", register(api) {
    api.registerPanelPage?.({ id: BACKGROUND_TASKS_PANEL, title: "Background tasks", localizeTitle: inboxTitle, icon: "backgroundTasks",
      render: (_tab, ctx) => <InboxPanel key={ctx.activeActorId} projection={ctx.activeProjection} processJobSession={ctx.processJobSession} /> });
    api.registerRailAction?.({ id: BACKGROUND_TASKS_PANEL, label: "Background tasks", localizeLabel: inboxTitle, pageId: BACKGROUND_TASKS_PANEL, icon: "backgroundTasks",
      badge: ctx => {
        const count = inboxItems(ctx.activeProjection).length;
        return count ? <span>{count > 99 ? "99+" : count}</span> : null;
      } });
  } };
}

function BashDetails({ item, processJobSession, zh, summary, detail }: {
  item: InboxItem; processJobSession?: ProcessJobSession; zh: boolean; summary: React.ReactNode; detail: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const jobId = processJobId(item);
  const jobs = processJobSession?.processJobs;
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className={styles.row}>{summary}</summary>
    {detail}
    {open && jobs && jobId &&
      <LiveJob key={jobId} jobs={jobs} jobId={jobId} initiallyDetached={item.detached}
        durableStatus={item.status} historicOutput={item.detail} zh={zh} />}
  </details>;
}
