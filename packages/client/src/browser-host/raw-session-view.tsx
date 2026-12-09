import "./raw-session-view.css";
import { ActorModelContext, isModelContextEntry } from "./actor-model-context.js";
import React, { useEffect, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import type { ActorStatus } from "@duya-ai/protocol";
import type { ActorTreeSnapshot, SessionHubPort, OpenSessionHandle, SessionSummary } from "@duya/plugin/session";
import { Button, IconButton, Input } from "@duya/ui/primitives";

const statusLabels: Record<ActorStatus, string> = {
  CREATED: "已创建", STARTING: "正在启动", ACTIVE: "运行中", PARKED: "休眠中",
  STOPPING: "正在停止", TERMINATED: "已结束", FAILED: "失败",
};

function ActorStatusBadge({ status, zh }: { status: ActorStatus; zh: boolean }) {
  return <span className="duya-diagnostics-status" data-status={status}>
    {zh ? statusLabels[status] : status}
  </span>;
}

function ActorNode({ tree, id }: { tree: ActorTreeSnapshot; id: string }) {
  const node = tree.nodes[id];
  if (!node) return null;
  return <li><details><summary>{id} · {node.actor.status}</summary>
    <pre>{JSON.stringify(node.actor, null, 2)}</pre>
    {node.children.length > 0 && <ul>{node.children.map(child => <ActorNode key={child} tree={tree} id={child} />)}</ul>}
  </details></li>;
}

function RawSession({ session, summary, zh, onError }: {
  session: OpenSessionHandle; summary?: SessionSummary; zh: boolean; onError: (error: unknown) => void;
}) {
  const state = useSyncExternalStore(session.store.subscribe, session.store.getSnapshot);
  const events = state.entries.filter(entry => !isModelContextEntry(entry));
  const usage = state.actorTree?.usage ?? state.actor?.usage;
  const budget = state.actorTree?.budget ?? state.actor?.budget;
  return <article aria-label={zh ? "Actor 记录" : "Actor records"}>
    <h1>{summary?.title || session.actorId}</h1>
    <div className="duya-diagnostics-meta">
      <ActorStatusBadge status={state.status} zh={zh} />
      <code>{session.actorId}</code>
    </div>
    <dl className="duya-diagnostics-facts">
      {summary?.harnessName && <div><dt>Harness</dt><dd>{summary.harnessName}</dd></div>}
      {summary?.workspace && <div><dt>{zh ? "工作区" : "Workspace"}</dt><dd>{summary.workspace}</dd></div>}
      <div><dt>{zh ? "检查点" : "Checkpoint"}</dt><dd>#{state.cpSeq}</dd></div>
      <div><dt>{zh ? "事件序号" : "Journal sequence"}</dt><dd>#{state.lastJournalSeq}</dd></div>
    </dl>
    {state.actorTreeError && <p role="alert">{state.actorTreeError}</p>}
    {state.pendingTraps.length > 0 && <section className="duya-diagnostics-section">
      <h2>{zh ? "待审批" : "Pending approvals"}</h2>
      {state.pendingTraps.map(trap => <section key={trap.trap_id} aria-label={zh ? "审批请求" : "Approval request"}>
        <p>{trap.actor_id} · {trap.resource}:{trap.action}</p>
        <div className="duya-diagnostics-meta">
          <Button onClick={() => void session.approveTrap(trap.trap_id).catch(onError)}>{zh ? "批准" : "Approve"}</Button>
          <Button onClick={() => void session.denyTrap(trap.trap_id).catch(onError)}>{zh ? "拒绝" : "Deny"}</Button>
        </div>
      </section>)}
    </section>}
    <section className="duya-diagnostics-section" aria-label={zh ? "事件日志" : "Event log"}>
      <h2>{zh ? "事件日志" : "Event log"} <span>· {events.length}</span></h2>
      {events.length === 0 ? <p>{zh ? "暂无可显示的事件。" : "No recorded entries to display."}</p> :
        <ol className="duya-diagnostics-log">{events.map(entry => <li key={entry.entry_id}>
          <details><summary>
            <strong>{entry.kind}</strong>
            <span>#{entry.entry_seq} · {new Date(entry.created_at_ms).toLocaleString(zh ? "zh-CN" : "en")}</span>
          </summary><pre>{JSON.stringify(entry.data, null, 2)}</pre></details>
        </li>)}</ol>}
    </section>
    {state.actorTree && <details className="duya-diagnostics-section">
      <summary>{zh ? "Actor 树" : "Actor tree"}</summary>
      <ul><ActorNode tree={state.actorTree} id={state.actorTree.rootId} /></ul>
      <ActorModelContext entries={state.entries} zh={zh} />
    </details>}
    {!state.actorTree && <ActorModelContext entries={state.entries} zh={zh} />}
    {usage && budget && <details className="duya-diagnostics-section">
      <summary>{zh ? "用量与预算" : "Usage and budget"}</summary>
      <dl>
        <dt>{zh ? "用量" : "Usage"}</dt><dd><pre>{JSON.stringify(usage, null, 2)}</pre></dd>
        <dt>{zh ? "限额" : "Limits"}</dt><dd><pre>{JSON.stringify(budget, null, 2)}</pre></dd>
      </dl>
    </details>}
  </article>;
}

export function RawSessionView({ hub, zh, sidebar, onBack }: {
  hub: SessionHubPort; zh: boolean; sidebar: HTMLElement | null; onBack: () => void;
}) {
  const { summaries, activeActorId, activeProjection } = useSyncExternalStore(hub.subscribe, hub.getSnapshot);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const showError = (cause: unknown) => {
    if (cause instanceof Error && cause.name === "AbortError") return;
    setError(cause instanceof Error ? cause.message : String(cause));
  };
  useEffect(() => {
    let live = true;
    setLoading(true);
    void hub.refreshSummaries().catch(cause => { if (live) showError(cause); }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; void hub.dispose(); };
  }, [hub]);

  const refresh = () => {
    setError("");
    setLoading(true);
    void hub.refreshSummaries().catch(showError).finally(() => setLoading(false));
  };
  const search = query.trim().toLowerCase();
  const items = summaries.filter(item => !search ||
    [item.title, item.actorId, item.harnessName, item.status, statusLabels[item.status]].some(value => value?.toLowerCase().includes(search)));
  const session = hub.getActive();

  return <section className="duya-diagnostics" aria-label={zh ? "Kernel 诊断" : "Kernel diagnostics"}>
    {sidebar && createPortal(
      <section className="duya-diagnostics-sidebar" aria-label={zh ? "Actor 列表" : "Kernel actors"} aria-busy={loading}>
        <header>
          <IconButton icon="back" label={zh ? "返回 Kernel 设置" : "Back to Kernel settings"} onClick={onBack} />
          <strong>Actors <span>{summaries.length}</span></strong>
          <IconButton icon="refresh" label={zh ? "刷新 Actor 列表" : "Refresh actors"} onClick={refresh} disabled={loading} />
        </header>
        <Input type="search" aria-label={zh ? "搜索 Actor" : "Search actors"} placeholder={zh ? "搜索 Actor" : "Search actors"} value={query}
          onChange={event => setQuery(event.target.value)} />
        {items.length === 0 ? <p>{loading ? (zh ? "正在加载…" : "Loading…") : search ? (zh ? "未找到匹配的 Actor" : "No matching actors") :
          (zh ? "暂无 Actor" : "No actors yet")}</p> : <ul>
          {items.map(item => <li key={item.actorId}>
            <button type="button" aria-current={activeActorId === item.actorId ? "true" : undefined}
              onClick={() => { setError(""); void hub.openOrFocus(item.actorId).catch(showError); }}>
              <span className="duya-diagnostics-actor-title" title={item.title || item.actorId}>{item.title || item.actorId}</span>
              <ActorStatusBadge status={item.actorId === activeActorId ? activeProjection?.status ?? item.status : item.status} zh={zh} />
            </button>
          </li>)}
        </ul>}
      </section>, sidebar)}
    {error && <p role="alert">{error}</p>}
    {session
      ? <RawSession key={session.actorId} session={session} summary={summaries.find(item => item.actorId === session.actorId)} zh={zh} onError={showError} />
      : <div className="duya-diagnostics-empty">
        <h1>{zh ? "尚未选择 Actor" : "No actor selected"}</h1>
        <p>{zh ? "从侧栏选择一个 Actor，查看运行状态和事件日志。" : "Select an actor from the sidebar to see its status and event log."}</p>
      </div>}
  </section>;
}
