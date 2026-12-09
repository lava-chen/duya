import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { getSessionModelProfile, selectSessionModelProfile } from "@duya/agent-coding/presentation";
import { MarkdownView } from "@duya/ui/agent";
import { Button, Icon, IconButton, Menu, MenuItem } from "@duya/ui/primitives";
import { SplitPane } from "@duya/ui/workspace";
import styles from "./coordinator.module.css";
import { ProjectModelMenu } from "./project-model-menu.js";
import { CoordinatorComposer } from "./coordinator-composer.js";
import { NewProjectDialog } from "./new-project-dialog.js";
import { buildProjectLaunch, coordinatorProjects, coordinatorProtocol, readProjectStyle, sameWorkspace, workspaceName, type ProjectStyle, type ProjectWorkspace } from "./project-launch.js";
import type { AgentUiPlugin, HostContext } from "@duya/ui";
import type { OpenSessionHandle, SessionSummary } from "@duya/plugin/session";
import type { JsonValue } from "@duya-ai/protocol";
import {
  coordinatorPresentation,
  type CoordinatorSessionProjection,
} from "../presentation.js";

export function CoordinatorProjectView({ host }: { host: HostContext }) {
  const client = useMemo(
    () => host.sessions.withPresentation(coordinatorPresentation),
    [host.sessions],
  );
  const zh = host.locale.toLowerCase().startsWith("zh");
  const t = (en: string, cn: string) => zh ? cn : en;
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const canCreate = host.canCreateLocalSessions && Boolean(host.bridge.chooseDirectory || host.config?.localEnvironments);
  const started = useRef(new Set<string>());
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [conversationWidth, setConversationWidth] = useState(72);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const thread = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const inFlight = useRef(false);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(host.sidebar?.initialSessionId ?? null);
  const [projection, setProjection] = useState<CoordinatorSessionProjection | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const input = activeId ? drafts[activeId] ?? "" : "";
  const [sending, setSending] = useState(false);
  const [selectedAgent, setSelectedAgent] = useState<{ projectId: string; actorId: string }>();
  const [observedAgent, setObservedAgent] = useState<CoordinatorSessionProjection>();
  const [agentLoadFailed, setAgentLoadFailed] = useState(false);
  const agentId = selectedAgent?.projectId === activeId && projection?.actorId === activeId
    && Object.hasOwn(projection.agents, selectedAgent.actorId) ? selectedAgent.actorId : undefined;
  const [agentDraft, setAgentDraft] = useState("");
  useEffect(() => {
    setObservedAgent(undefined);
    setAgentLoadFailed(false);
    setAgentDraft("");
    if (!agentId || !sidebarOpen) return;
    let closed = false;
    let dispose: (() => void) | undefined;
    void client.openSession(agentId).then(handle => {
      if (closed) { void handle.close(); return; }
      setObservedAgent(handle.store.getSnapshot());
      const unsubscribe = handle.store.subscribe(() => { if (!closed) setObservedAgent(handle.store.getSnapshot()); });
      dispose = () => { unsubscribe(); void handle.close(); };
    }).catch(() => { if (!closed) setAgentLoadFailed(true); });
    return () => { closed = true; dispose?.(); };
  }, [agentId, client, sidebarOpen]);
  const handleRef = useRef<OpenSessionHandle<CoordinatorSessionProjection> | null>(null);

  useEffect(() => {
    let cancelled = false;
    void client.listSessionSummaries().then((list) => {
      if (cancelled) return;
      const coordSessions = coordinatorProjects(list);
      setSessions(coordSessions);
      setActiveId(current => coordSessions.some(s => s.actorId === current) ? current : coordSessions[0]?.actorId ?? null);
      setLoading(false);
    }).catch(() => { if (!cancelled) { setLoading(false); setLoadFailed(true); } });
    return () => { cancelled = true; };
  }, [client]);

  useEffect(() => {
    if (!activeId) {
      handleRef.current = null;
      setProjection(null);
      return;
    }
    setProjection(null);
    setLoadFailed(false);
    following.current = true;
    let disposed = false;
    let unsub: (() => void) | undefined;
    let closeHandle: (() => Promise<void>) | undefined;

    void client.openSession(activeId).then((handle) => {
      if (disposed) {
        void handle.close();
        return;
      }
      handleRef.current = handle;
      closeHandle = () => handle.close();
      setProjection(handle.store.getSnapshot());
      unsub = handle.store.subscribe(() => {
        setProjection(handle.store.getSnapshot());
      });
    }).catch(() => { if (!disposed) setLoadFailed(true); });

    return () => {
      disposed = true;
      handleRef.current = null;
      unsub?.();
      void closeHandle?.();
    };
  }, [client, activeId]);

  const sendPayload = async (payload: JsonValue) => {
    const handle = handleRef.current;
    if (!handle || inFlight.current) return false;
    inFlight.current = true;
    setSending(true);
    try {
      await handle.send(payload);
      return true;
    } catch (err) {
      host.notify(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  };

  const selectProjectModel = async (profileId: string) => {
    const handle = handleRef.current;
    if (!handle || handle.actorId !== activeId || inFlight.current || projection?.phase === "active") return;
    inFlight.current = true;
    setSending(true);
    try {
      await handle.allowSelectedModel?.(profileId);
      await selectSessionModelProfile(handle, profileId, undefined, coordinatorProtocol);
    } catch (error) {
      host.notify(error instanceof Error ? error.message : String(error));
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  };

  const handleSubmit = async (text: string) => {
    if (!text || !activeId) return;
    const initialized = projection?.projectId || started.current.has(activeId) || projection?.replies.length
      || projection?.questions.length || Object.keys(projection?.tasks ?? {}).length;
    const payload = initialized ? { kind: "project.message", text }
      : { kind: "project.start", project_id: `project-${activeId}`, goal: text, tasks: [] };
    if (await sendPayload(payload as JsonValue)) {
      started.current.add(activeId);
      setDrafts(current => current[activeId]?.trim() === text ? { ...current, [activeId]: "" } : current);
    }
  };

  const tasks = Object.values(projection?.tasks ?? {});
  const agents = Object.values(projection?.agents ?? {});
  const documents = Object.entries(projection?.documents ?? {});
  const worker = observedAgent?.actorId === agentId ? observedAgent : undefined;
  const workerHistory = [
    ...(worker?.replies ?? []).map(item => ({ key: `reply:${item.seq}`, message: item.message })),
    ...(worker?.entries ?? []).flatMap(entry => {
      if (entry.kind !== "conversation.user_msg" && entry.kind !== "conversation.assistant_turn") return [];
      const parts = (entry.data as { content?: readonly { type?: string; text?: string }[] } | null)?.content;
      if (!Array.isArray(parts)) return [];
      const message = parts.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text).join("\n");
      return message ? [{ key: entry.entry_id, message }] : [];
    }),
  ];
  const actorStatus = (status: string) => ({
    ACTIVE: t("Working", "工作中"), CREATED: t("Starting", "启动中"), PARKED: t("Waiting", "等待中"),
    READY: t("Ready", "可派活"), FAILED: t("Failed", "失败"), TERMINATED: t("Stopped", "已停止"),
  })[status] ?? status;
  const sendToSelectedAgent = async (text: string) => {
    if (!agentId || !text || projection?.actorId !== activeId) return;
    if (await sendPayload({ kind: "project.agent.send", actor_id: agentId, text })) {
      setAgentDraft(current => current.trim() === text ? "" : current);
    }
  };
  const traps = projection?.pendingTraps ?? [];
  const titleFor = (session: SessionSummary) =>
    session.title?.trim() || (session.workspace ? workspaceName(session.workspace) : t("Untitled project", "未命名项目"));
  const activeIndex = sessions.findIndex(session => session.actorId === activeId);
  const title = activeIndex >= 0 ? titleFor(sessions[activeIndex]) : "Coordinator";
  const selectSession = useCallback((id: string) => {
    setActiveId(id);
  }, []);
  const openExisting = (id: string) => { setActiveId(id); setNewProjectOpen(false); };
  const createProject = async (name: string, workspace: ProjectWorkspace, id: string, appearance: ProjectStyle, workerProfiles: readonly string[]) => {
    if (!canCreate) return;
    const existing = coordinatorProjects(await client.listSessionSummaries()).find(project => sameWorkspace(project.workspace, workspace.path));
    if (existing) {
      setSessions(current => current.some(item => item.actorId === existing.actorId) ? current : [existing, ...current]);
      openExisting(existing.actorId);
      return;
    }
    const spec = buildProjectLaunch(host, workspace, name, id, appearance, workerProfiles);
    const result = await client.createSession(spec);
    const project: SessionSummary = {
      actorId: result.actor_id, protocol: coordinatorProtocol, title: name, traits: spec.traits ?? [],
      workspace: workspace.path, environmentKind: "local", status: result.status, cpSeq: result.cp_seq,
      parentActorId: null, forkedFromActorId: null, createdAtMs: Date.now(), updatedAtMs: Date.now(),
    };
    setSessions(current => [project, ...current.filter(item => item.actorId !== project.actorId)]);
    openExisting(project.actorId);
  };
  const newProjectLabel = t("New project", "新建项目");
  const reportNavigation = host.sidebar?.reportNavigation;
  useEffect(() => () => reportNavigation?.(), [reportNavigation]);
  useEffect(() => {
    reportNavigation?.({ title, sessionId: activeId ?? undefined, openSession: selectSession });
  }, [reportNavigation, title, activeId, selectSession]);

  const timeline = useMemo(() => {
    const items = [
      ...(projection?.userMessages ?? []).map(({ seq, message }) => ({ seq, message, kind: "user", options: undefined as readonly string[] | undefined })),
      ...(projection?.replies ?? []).map(({ seq, message }) => ({ seq, message, kind: "reply", options: undefined as readonly string[] | undefined })),
      ...(projection?.questions ?? []).map(({ seq, question, options }) => ({ seq, message: question, kind: "question", options })),
    ].sort((a, b) => a.seq - b.seq);
    const grouped: Array<(typeof items)[number] & { repeats: number; failure: boolean }> = [];
    for (const item of items) {
      const failure = item.kind === "reply" && /^Unable to plan next action after /u.test(item.message);
      const previous = grouped.at(-1);
      if (failure && previous?.failure && previous.message === item.message) previous.repeats++;
      else grouped.push({ ...item, failure, repeats: 1 });
    }
    return grouped;
  }, [projection?.userMessages, projection?.replies, projection?.questions]);

  useEffect(() => {
    const el = thread.current;
    if (el && following.current) el.scrollTop = el.scrollHeight;
  }, [activeId, timeline]);

  const phase = projection?.phase === "active" ? t("Running", "运行中")
    : projection?.phase === "waiting_human" ? t("Waiting for input", "等待回复")
    : t("Idle", "空闲");
  const panelTitle = projection?.native ? t("Project", "项目") : t("Project tasks", "项目任务");
  const sessionsNav = <nav className={styles.sessions} aria-label={t("Project sessions", "项目会话")}>
    <div className={styles.projectsHeading}>
      <h2>{t("Projects", "项目")}</h2>
      {canCreate && <IconButton icon="plus" label={newProjectLabel} disabled={loading} onClick={() => setNewProjectOpen(true)} />}
    </div>
    {sessions.map(session => <button type="button" key={session.actorId} title={session.workspace || session.actorId}
      aria-current={session.actorId === activeId ? "page" : undefined} onClick={() => selectSession(session.actorId)}>
      <span>{titleFor(session)}</span>
    </button>)}
    {!sessions.length && !loading && <p>{t("No project sessions", "还没有项目会话")}</p>}
  </nav>;

  const projectStyle = readProjectStyle(projection?.actor?.metadata?.coordinatorAppearance);
  const conversation = (
    <section className={styles.main}>
      <header className={styles.header}>
        {projectStyle && <span className={styles.headerGlyph} data-project-color={projectStyle.color}><Icon name={projectStyle.icon} size="sm" /></span>}
        {!host.sidebar ? <select aria-label={t("Project session", "项目会话")} value={activeId ?? ""} onChange={event => selectSession(event.target.value)}>
          {!sessions.length && <option value="">{t("No project sessions", "还没有项目会话")}</option>}
          {sessions.map(session => <option key={session.actorId} value={session.actorId}>{titleFor(session)}</option>)}
        </select> : <strong title={activeId ?? undefined}>{title}</strong>}
        {!host.sidebar && canCreate && <IconButton icon="plus" label={newProjectLabel} disabled={loading} onClick={() => setNewProjectOpen(true)} />}
        {projection && <span className={styles.phase} data-phase={projection.phase}>
          {phase}{!projection.native && projection.wave > 0 && <span> · {t(`Wave ${projection.wave}`, `第 ${projection.wave} 轮`)}</span>}
        </span>}
        <button type="button" className={styles.panelToggle} aria-expanded={sidebarOpen} onClick={() => setSidebarOpen(open => !open)}>
          {panelTitle}{tasks.length > 0 ? ` · ${tasks.length}` : ""}{traps.length > 0 ? ` · ${t(`${traps.length} pending approval`, `${traps.length} 待审批`)}` : ""}
        </button>
      </header>
      <div ref={thread} className={styles.thread} onScroll={event => {
        const el = event.currentTarget;
        following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
      }}>
        <div className={styles.messageLane}>
          {!timeline.length && <div className={styles.empty}>
            <strong>{loadFailed ? t("Could not load the project", "无法加载项目") : loading || (activeId && !projection) ? t("Loading project…", "正在加载项目…")
              : !activeId ? t("No project selected", "尚未打开项目") : t("What should we work on?", "想推进什么项目？")}</strong>
            {!loading && !activeId && (canCreate
              ? <Button type="button" onClick={() => setNewProjectOpen(true)}>{newProjectLabel}</Button>
              : <p>{t("This host cannot create projects. Create a Coordinator session on the Kernel host.", "当前连接不支持新建项目。请在 Kernel 所在的设备上创建 Coordinator 会话。")}</p>)}
          </div>}
          {timeline.map(item => <article key={item.seq} className={styles.entry} data-coordinator-message={item.failure ? "error" : item.kind} data-kind={item.failure ? "error" : item.kind}>
            {item.failure ? <>
              <strong>{t("Planning failed", "规划失败")}{item.repeats > 1 && <span className={styles.repeats}> ×{item.repeats}</span>}</strong>
              {/HTTP 400\b/u.test(item.message) && <p>{t("The model provider rejected the request (HTTP 400). Check the configured model and provider.", "模型服务拒绝了请求（HTTP 400）。请检查所选模型与服务配置。")}</p>}
              <details><summary>{t("Technical details", "技术详情")}</summary><p>{item.message}</p></details>
            </> : <MarkdownView source={item.message} />}
            {item.options && item.options.length > 0 && <div className={styles.actions}>{item.options.map((option, index) =>
              <button key={index} type="button" disabled={!projection || sending}
                onClick={() => void sendPayload({ kind: "project.message", text: option })}>{option}</button>)}</div>}
          </article>)}
        </div>
      </div>
      <div className={styles.composerDock}>
        <div className={styles.messageLane}>
          {projection?.notice && <p role="status" className={styles.composerNotice}>{projection.notice.message}</p>}
          <CoordinatorComposer value={input} onChange={value => {
            if (activeId) setDrafts(current => ({ ...current, [activeId]: value }));
          }}
            onSubmit={text => void handleSubmit(text)}
            label={t("Project instruction", "项目指令")}
            submitLabel={t("Send", "发送")}
            placeholder={t("Message Coordinator…", "给 Coordinator 发消息…")}
            leading={host.openPluginCenter && projection ? (
              <Menu label={t("Add context", "添加上下文")} icon="plus">
                <MenuItem icon="plugin" onClick={() => host.openPluginCenter?.("mcp")}>
                  {t("Manage MCP servers…", "管理 MCP 服务…")}
                </MenuItem>
              </Menu>
            ) : undefined}
            model={host.config?.models && projection?.actorId === activeId && (
              <ProjectModelMenu key={activeId} config={host.config} zh={zh}
                profile={getSessionModelProfile(projection) ?? "default"}
                disabled={sending || projection.phase === "active"} select={selectProjectModel} />
            )}
            disabled={!projection || sending} />
        </div>
      </div>
    </section>
  );
  const taskPanel = (
      <aside className={styles.panel} aria-label={panelTitle}>
        <header><strong>{panelTitle}</strong><button type="button" aria-label={t("Close tasks", "关闭任务面板")} onClick={() => setSidebarOpen(false)}>×</button></header>
        {traps.map(trap => <article className={styles.task} key={trap.trap_id}>
          <strong>{t("Approval required", "需要批准")}</strong>
          <p>{trap.resource}:{trap.action}</p>
          <div className={styles.actions}>
            <button type="button" onClick={() => void handleRef.current?.approveTrap(trap.trap_id)}>{t("Approve", "批准")}</button>
            <button type="button" onClick={() => void handleRef.current?.denyTrap(trap.trap_id)}>{t("Deny", "拒绝")}</button>
          </div>
        </article>)}
        {projection?.native && <h3 className={styles.panelSection}>{t("Tasks", "任务")}</h3>}
        {tasks.map(task => <article className={styles.task} key={task.id}>
          <div className={styles.taskHead}><strong title={task.id}>{task.title ?? task.id}</strong><span>{
            ({ running: t("Running", "运行中"), pending: t("Pending", "待处理"), done: t("Done", "已完成"), failed: t("Failed", "失败") } as Record<string, string>)[task.status] ?? task.status
          }</span></div>
          {task.description && <p>{task.description}</p>}
          {(task.priority || task.agentIds?.length || task.dependsOn?.length) && <p className={styles.panelMeta}>
            {[task.priority, task.agentIds?.length ? t(`${task.agentIds.length} linked agents`, `关联 ${task.agentIds.length} 个 Agent`) : null,
              task.dependsOn?.length ? t(`Depends on ${task.dependsOn.join(", ")}`, `依赖 ${task.dependsOn.join("、")}`) : null].filter(Boolean).join(" · ")}
          </p>}
          {Boolean(task.notes?.length || task.references?.length) && <details>
            <summary>{t("Notes and references", "备注与成果")}</summary>
            {task.notes?.map((note, index) => <p key={index}>{note}</p>)}
            {task.references?.map((ref, index) => <code key={index}>{ref}</code>)}
          </details>}
          {(task.worktreePath || task.changedFiles.length > 0 || task.lastFailures?.length) && <details>
            <summary>{t("Task details", "任务详情")}</summary>
            {task.worktreePath && <code>{task.worktreePath}</code>}
            {task.changedFiles.length > 0 && <ul>{task.changedFiles.map(file => <li key={file}>{file}</li>)}</ul>}
            {task.lastFailures?.map((failure, index) => <p key={index}>{failure}</p>)}
          </details>}
          {task.worktreePath && !projection?.native && <div className={styles.actions}>
            {(["diff", "apply", "cleanup"] as const).map(action => <button key={action} type="button" disabled={sending}
              onClick={() => void sendPayload({ kind: "project.worktree", task_id: task.id, action })}>
              {action === "diff" ? t("Diff", "查看差异") : action === "apply" ? t("Apply", "申请合入") : t("Clean up", "清理")}
            </button>)}
          </div>}
        </article>)}
        {!tasks.length && <p className={styles.panelEmpty}>{projection?.native ? t("No tasks yet.", "还没有任务。") : !traps.length && t("No tasks or approvals yet.", "还没有任务或待审批项。")}</p>}
        {projection?.native && <>
          <h3 className={styles.panelSection}>{t("Agents", "Agent")}</h3>
          {!agents.length && <p className={styles.panelEmpty}>{t("No agents yet.", "还没有 Agent。")}</p>}
          {agents.map(agent => <article className={styles.task} key={agent.id}>
            <div className={styles.taskHead}><strong title={agent.id}>{agent.label}</strong><span>{
              actorStatus((worker?.actorId === agent.id && worker.actor?.status)
                || projection.actorTree?.nodes[agent.id]?.actor.status || agent.status)
            }</span></div>
            <p className={styles.panelMeta}>{agent.harness} · {agent.mode}{agent.modelProfile && ` · ${agent.modelProfile}`}</p>
            {agent.worktree && <code className={styles.panelMeta}>{agent.worktree}</code>}
            <Button aria-expanded={agent.id === agentId} onClick={() => setSelectedAgent(agent.id === agentId || !activeId
              ? undefined : { projectId: activeId, actorId: agent.id })}>{t("Conversation", "查看对话")}</Button>
            {agentId === agent.id && <div className={styles.agentConversation}>
              {agentLoadFailed && <p role="alert">{t("Could not load agent history.", "无法加载 Agent 历史。")}</p>}
              {workerHistory.length ? <ol className={styles.agentTranscript}>{workerHistory.map(row =>
                <li key={row.key}><MarkdownView source={row.message} /></li>)}</ol>
                : !agentLoadFailed && <p>{worker ? t("No messages yet.", "还没有消息。") : t("Loading…", "正在加载…")}</p>}
              {agent.mode === "worker" && <CoordinatorComposer value={agentDraft} onChange={setAgentDraft} onSubmit={text => void sendToSelectedAgent(text)}
                label={t("Message this agent", "给此 Agent 发消息")}
                submitLabel={t("Send to agent", "发送给 Agent")} disabled={sending} />}
            </div>}
          </article>)}
          <h3 className={styles.panelSection}>{t("Project documents", "项目文档")}</h3>
          {!documents.length && <p className={styles.panelEmpty}>{t("No project documents yet.", "还没有项目文档。")}</p>}
          {documents.map(([path, body]) => <details className={styles.task} key={path}>
            <summary>{path}</summary><MarkdownView source={body} />
          </details>)}
          <h3 className={styles.panelSection}>{t("Agent notifications", "Agent 通知")}</h3>
          {!projection.workerNotices.length && <p className={styles.panelEmpty}>{t("No agent notifications yet.", "还没有 Agent 通知。")}</p>}
          {projection.workerNotices.slice(-20).reverse().map(notice => <article className={styles.task} key={notice.seq}>
            <strong>{projection.agents[notice.actorId]?.label ?? notice.actorId} · {actorStatus(notice.status)}</strong>
            <p>{notice.message}</p>
          </article>)}
        </>}
      </aside>
  );
  return <div className={styles.shell} data-panel-open={sidebarOpen}>
    {host.sidebar && createPortal(sessionsNav, host.sidebar.mount)}
    {newProjectOpen && canCreate && <NewProjectDialog host={host} projects={sessions} zh={zh}
      onClose={() => setNewProjectOpen(false)} onCreate={createProject} onOpenExisting={openExisting} />}
    <SplitPane primary={conversation} secondary={sidebarOpen ? taskPanel : undefined}
      label={t("Resize task panel", "调整任务面板宽度")} min={45} max={78} value={conversationWidth} onChange={setConversationWidth} />
  </div>;
}

export const coordinatorUi: AgentUiPlugin = {
  id: "builtin:duya-coordinator",
  name: "Coordinator",
  View: CoordinatorProjectView,
};

export default coordinatorUi;
