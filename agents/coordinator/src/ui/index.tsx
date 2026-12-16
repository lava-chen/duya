import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { getSessionModelProfile, selectSessionModelProfile } from "@duya/agent-coding/presentation";
import { MarkdownView } from "@duya/ui/agent";
import { Button, Icon, IconButton, Menu, MenuItem } from "@duya/ui/primitives";
import { SplitPane } from "@duya/ui/workspace";
import styles from "./coordinator.module.css";
import { jobsByMessage, MessageJobs } from "./message-jobs.js";
import { ProjectThreads } from "./project-threads.js";
import type { ProjectPullGate } from "./project-pull-gate.js";
import { ProjectThreadGit } from "./project-thread-git.js";
import { ProjectsHome } from "./projects-home.js";
import { overviewPreference, rememberOverview } from "./overview-preference.js";
import { VerifiedArtifacts } from "./verified-artifacts.js";
import { resolveThreadLink } from "./project-thread-links.js";
import { ProjectMaterialDialog } from "./project-material-dialog.js";
import { ProjectMemory } from "./project-memory.js";
import { ProjectContext } from "./project-context.js";
import { JobDetails, projectActivity } from "./project-activity.js";
import { ProjectModelMenu } from "./project-model-menu.js";
import { CoordinatorComposer } from "./coordinator-composer.js";
import { ProjectBriefSettings } from "./project-brief.js";
import { NewProjectDialog } from "./new-project-dialog.js";
import { activeProjectForWorkspace, buildProjectLaunch, coordinatorProjects, coordinatorProtocol, readProjectStyle, terminalProjectStatus, workspaceName, type ProjectStyle, type ProjectWorkspace } from "./project-launch.js";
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
  const [materialEditor, setMaterialEditor] = useState<string>();
  const [materialTarget, setMaterialTarget] = useState<{ actorId: string; path: string }>();
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [recovery, setRecovery] = useState<{ title: string; path: string; appearance?: ProjectStyle }>();
  const openNewProject = () => { setRecovery(undefined); setNewProjectOpen(true); };
  const canCreate = host.canCreateLocalSessions && Boolean(host.bridge.chooseDirectory || host.config?.localEnvironments);
  const started = useRef(new Set<string>());
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [pullGates, setPullGates] = useState<Record<string, ProjectPullGate & { expires: number }>>({});
  useEffect(() => {
    const expiry = Math.min(...Object.values(pullGates).map(item => item.expires));
    if (!Number.isFinite(expiry)) return;
    const timer = setTimeout(() => setPullGates(current =>
      Object.fromEntries(Object.entries(current).filter(([, item]) => item.expires > Date.now()))), Math.max(0, expiry - Date.now()));
    return () => clearTimeout(timer);
  }, [pullGates]);
  const [conversationWidth, setConversationWidth] = useState(60);
  const [threadWidth, setThreadWidth] = useState(57);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const thread = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const inFlight = useRef(false);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(host.sidebar?.initialSessionId ?? null);
  const [projection, setProjection] = useState<CoordinatorSessionProjection | null>(null);
  const [confirmedTerminal, setConfirmedTerminal] = useState<ReadonlySet<string>>(() => new Set());
  const activeSummary = sessions.find(session => session.actorId === activeId);
  const currentActor = projection && projection.actorId === activeId ? projection.actor : undefined;
  const terminal = Boolean(activeId && (confirmedTerminal.has(activeId) ||
    terminalProjectStatus(currentActor?.status ?? activeSummary?.status)));
  useEffect(() => {
    if (!activeId || !currentActor?.status) return;
    const status = currentActor.status;
    setSessions(list => list.map(row => row.actorId === activeId && row.status !== status ? { ...row, status } : row));
  }, [activeId, currentActor?.status]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const input = activeId ? drafts[activeId] ?? "" : "";
  const [sending, setSending] = useState(false);
  const [submittingProject, setSubmittingProject] = useState<string>();
  const [selectedAgent, setSelectedAgent] = useState<{ projectId: string; actorId: string }>();
  const [jobTarget, setJobTarget] = useState<{ projectId: string; actorId: string; jobId: string }>();
  const [observedAgent, setObservedAgent] = useState<CoordinatorSessionProjection>();
  const [agentLoadFailed, setAgentLoadFailed] = useState(false);
  const agentId = selectedAgent?.projectId === activeId && projection?.actorId === activeId
    && Object.hasOwn(projection.agents, selectedAgent.actorId) ? selectedAgent.actorId : undefined;
  const [agentDraft, setAgentDraft] = useState("");
  useEffect(() => {
    setObservedAgent(undefined);
    setAgentLoadFailed(false);
    setAgentDraft("");
    if (!agentId || !sidebarOpen || !projection?.native) return;
    let closed = false;
    let dispose: (() => void) | undefined;
    void client.openSession(agentId).then(handle => {
      if (closed) { void handle.close(); return; }
      setObservedAgent(handle.store.getSnapshot());
      const unsubscribe = handle.store.subscribe(() => { if (!closed) setObservedAgent(handle.store.getSnapshot()); });
      dispose = () => { unsubscribe(); void handle.close(); };
    }).catch(() => { if (!closed) setAgentLoadFailed(true); });
    return () => { closed = true; dispose?.(); };
  }, [agentId, client, sidebarOpen, projection?.native]);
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
    if (!handle || handle.actorId !== activeId || terminal || inFlight.current) return false;
    inFlight.current = true;
    setSending(true);
    try {
      await handle.send(payload);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/\bactor act_[a-z0-9]+ is terminal\b/iu.test(message)) {
        setConfirmedTerminal(current => new Set([...current, handle.actorId]));
      } else host.notify(message);
      return false;
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  };

  const selectProjectModel = async (profileId: string) => {
    const handle = handleRef.current;
    if (!handle || handle.actorId !== activeId || terminal || inFlight.current || projection?.phase === "active") return;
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
    setSubmittingProject(activeId);
    try {
      if (await sendPayload(payload as JsonValue)) {
        started.current.add(activeId);
        setDrafts(current => current[activeId]?.trim() === text ? { ...current, [activeId]: "" } : current);
      }
    } finally { setSubmittingProject(current => current === activeId ? undefined : current); }
  };

  const tasks = Object.values(projection?.tasks ?? {});
  const priorityLabel = (priority?: string) => priority === "normal" ? undefined : priority;
  const agents = Object.values(projection?.agents ?? {});
  const documents = Object.entries(projection?.documents ?? {});
  const worker = observedAgent?.actorId === agentId ? observedAgent : undefined;
  const workerHistory = [
    ...(worker?.replies ?? []).map(item => ({ key: `reply:${item.seq}`, message: item.message, user: false })),
    ...(worker?.entries ?? []).flatMap(entry => {
      if (entry.kind !== "conversation.user_msg" && entry.kind !== "conversation.assistant_turn") return [];
      const parts = (entry.data as { content?: readonly { type?: string; text?: string }[] } | null)?.content;
      if (!Array.isArray(parts)) return [];
      const message = parts.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text).join("\n");
      return message ? [{ key: entry.entry_id, message, user: entry.kind === "conversation.user_msg" }] : [];
    }),
  ];
  const actorStatus = (status: string) => ({
    ACTIVE: t("Working", "工作中"), CREATED: t("Starting", "启动中"), PARKED: t("Waiting", "等待中"),
    READY: t("Ready", "可派活"), FAILED: t("Failed", "失败"), TERMINATED: t("Stopped", "已停止"),
  })[status] ?? status;
  const sendToSelectedAgent = async (text: string, mode: "send" | "steer" = "send") => {
    if (!agentId || !text || projection?.actorId !== activeId) return;
    if (await sendPayload({ kind: mode === "steer" ? "project.agent.steer" : "project.agent.send", actor_id: agentId, text })) {
      setAgentDraft(current => current.trim() === text ? "" : current);
    }
  };
  const traps = projection?.pendingTraps ?? [];
  const liveStatusOf = (agent: typeof agents[number]) => (worker?.actorId === agent.id && worker.actor?.status)
    || projection?.actorTree?.nodes[agent.id]?.actor.status || agent.status;
  const visibleAgents = agents.filter(a => !a.archived);
  const archivedAgents = agents.filter(a => a.archived);
  const constraints = projection?.constraints ?? [];
  const awaitingReply = projection?.phase === "waiting_human";
  const latestQuestion = awaitingReply ? projection.questions.at(-1) : undefined;
  const hasDetails = Boolean(projection && projection.actorId === activeId && (
    traps.length || tasks.length || latestQuestion || (projection.native && (
      agents.length || projection.suggestedThreads?.length || constraints.length || documents.length || projection.workerNotices.length
    ))
  ));
  const nativeOverview = Boolean(activeId && projection?.actorId === activeId &&
    (projection.native || overviewPreference(activeId) !== undefined));
  const needsAttention = Boolean(traps.length || latestQuestion || visibleAgents.some(agent =>
    agent.stallReason || liveStatusOf(agent) === "FAILED"));
  const panelOpen = (nativeOverview || hasDetails) && sidebarOpen;
  const activity = projection && (hasDetails || awaitingReply || projection.phase === "active")
    ? projectActivity(projection, t) : null;
  const activityId = React.useId();
  const completed = tasks.filter(task => task.status === "done").length;
  const pendingChanges = visibleAgents.filter(a => a.worktree && !a.worktreeApplied && !a.worktreeCleaned).length;
  const activityText = activity && [activity.label, activity.detail].filter(Boolean).join(" · ");
  const replyTarget = useRef<HTMLElement>(null);
  useEffect(() => {
    setSidebarOpen(Boolean(activeId && overviewPreference(activeId))); setJobTarget(undefined); setSelectedAgent(undefined);
    setMaterialEditor(undefined); setMaterialTarget(undefined);
  }, [activeId]);
  const formatTok = (n: number) => n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}K` : String(n);
  const coordUsage = projection?.actor?.usage;
  const coordTok = (coordUsage?.input_tokens ?? 0) + (coordUsage?.output_tokens ?? 0);
  const workerTok = Object.values(projection?.actorTree?.nodes ?? {}).reduce((sum, node) =>
    node.actor.actor_id !== projection?.actorId ? sum + node.actor.usage.input_tokens + node.actor.usage.output_tokens : sum, 0);
  const totalTok = coordTok + workerTok;
  const titleFor = (session: SessionSummary) =>
    session.title?.trim() || (session.workspace ? workspaceName(session.workspace) : t("Untitled project", "未命名项目"));
  const activeIndex = sessions.findIndex(session => session.actorId === activeId);
  const title = activeIndex >= 0 ? titleFor(sessions[activeIndex]) : "Coordinator";
  const selectSession = useCallback((id: string) => {
    setActiveId(id);
  }, []);
  const openExisting = (id: string) => { setActiveId(id); setNewProjectOpen(false); };
  const createProject = async (name: string, workspace: ProjectWorkspace, id: string, appearance: ProjectStyle, workerProfiles: readonly string[], defaultWorkerProfile?: string) => {
    if (!canCreate) return;
    const existing = activeProjectForWorkspace(coordinatorProjects(await client.listSessionSummaries()), workspace.path);
    if (existing) {
      setSessions(current => current.some(item => item.actorId === existing.actorId) ? current : [existing, ...current]);
      openExisting(existing.actorId);
      return;
    }
    const spec = buildProjectLaunch(host, workspace, name, id, appearance, workerProfiles, defaultWorkerProfile);
    const result = await client.createSession(spec);
    const project: SessionSummary = {
      actorId: result.actor_id, protocol: coordinatorProtocol, title: name, traits: spec.traits ?? [],
      workspace: workspace.path, environmentKind: "local", status: result.status, cpSeq: result.cp_seq,
      parentActorId: null, forkedFromActorId: null, createdAtMs: Date.now(), updatedAtMs: Date.now(),
    };
    rememberOverview(project.actorId, true);
    setSessions(current => [project, ...current.filter(item => item.actorId !== project.actorId)]);
    openExisting(project.actorId);
  };
  const newProjectLabel = t("New project", "新建项目");
  const reportNavigation = host.sidebar?.reportNavigation;
  useEffect(() => () => reportNavigation?.(), [reportNavigation]);
  useEffect(() => {
    reportNavigation?.({ title, sessionId: activeId ?? undefined, openSession: selectSession });
  }, [reportNavigation, title, activeId, selectSession]);

  const linkedJobs = useMemo(() => projection?.native && projection.actorId === activeId
    ? jobsByMessage(projection) : undefined, [activeId, projection?.actorId, projection?.native,
      projection?.agents, projection?.userMessages, projection?.replies]);
  const openJob = (actorId: string, jobId: string) => {
    if (!activeId || projection?.actorId !== activeId || !Object.hasOwn(projection.agents, actorId)
      || !projection.agents[actorId]?.jobs?.some(j => j.jobId === jobId)) return;
    setJobTarget({ projectId: activeId, actorId, jobId });
    setSelectedAgent({ projectId: activeId, actorId });
    setSidebarOpen(true);
  };
  const focusedAgent = agentId ? projection?.agents[agentId] : undefined;
  const focusedJob = focusedAgent?.jobs?.find(job => job.jobId === jobTarget?.jobId);
  const showThread = Boolean(focusedAgent);
  const compactActivity = Boolean(linkedJobs?.size && !activity?.attention);
  const showOverview = () => { setJobTarget(undefined); setSelectedAgent(undefined); };
  const setOverviewOpen = (open: boolean) => {
    if (nativeOverview && activeId) rememberOverview(activeId, open);
    setSidebarOpen(open);
  };
  const closePanel = () => { setOverviewOpen(false); showOverview(); };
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

  const currentTurn = !terminal && activeId && projection?.actorId === activeId && (
    submittingProject === activeId || projection.phase === "active"
  );
  const inProgress = Boolean(currentTurn && !traps.length && !latestQuestion);
  useEffect(() => {
    const el = thread.current;
    if (el && following.current) el.scrollTop = el.scrollHeight;
  }, [activeId, timeline, linkedJobs, inProgress]);

  const panelTitle = nativeOverview ? t("Overview", "概览") : t("Project tasks", "项目任务");
  const togglePanel = () => { if (showThread) showOverview(); else setOverviewOpen(!panelOpen); };
  const sessionsNav = <nav className={styles.sessions} aria-label={t("Project sessions", "项目会话")}>
    <div className={styles.projectsHeading}>
      <h2>{t("Projects", "项目")}</h2>
      {canCreate && <IconButton icon="plus" label={newProjectLabel} disabled={loading} onClick={openNewProject} />}
    </div>
    {sessions.map(session => <React.Fragment key={session.actorId}>
      <button type="button" className={styles.projectNavRow} title={session.workspace || session.actorId}
        aria-current={session.actorId === activeId ? "page" : undefined} onClick={() => selectSession(session.actorId)}>
        <Icon name="folder" size="sm" /><span>{titleFor(session)}</span>
        {terminalProjectStatus(session.status) && <small>{t("Ended", "已终止")}</small>}
      </button>
      {session.actorId === activeId && hasDetails && activity && !nativeOverview && <button type="button" className={styles.sessionActivity}
        aria-label={t(`Activity for ${title}`, `${title}的进度`)} aria-describedby={activityId}
        aria-expanded={panelOpen && !showThread} title={compactActivity ? panelTitle : activityText ?? undefined} data-attention={activity.attention || undefined}
        onClick={togglePanel}>
        <Icon name={activity.attention ? "chat" : "backgroundTasks"} size="sm" />
        <span className={styles.activityLabel}>{compactActivity ? panelTitle : activity.label}</span>
        {tasks.length > 0 && <span className={styles.progress}>{completed}/{tasks.length}</span>}
      </button>}
    </React.Fragment>)}
    {!sessions.length && !loading && <p>{t("No project sessions", "还没有项目会话")}</p>}
  </nav>;

  const projectMetadata = projection?.actor?.metadata;
  const projectStyle = readProjectStyle(projectMetadata && typeof projectMetadata === "object" && !Array.isArray(projectMetadata)
    ? projectMetadata.coordinatorAppearance : undefined);
  const canAddMaterial = !terminal && activeId && projection?.actorId === activeId && (projection.native || !projection.projectId);
  const openMaterial = () => { if (canAddMaterial) setMaterialEditor(activeId); };
  const conversation = (!loading && !loadFailed && !activeId) ? (
    <ProjectsHome canCreate={canCreate} onCreate={openNewProject} t={t} />
  ) : (
    <section className={styles.main}>
      <header className={styles.header}>
        {projectStyle && <span className={styles.headerGlyph} data-project-color={projectStyle.color}><Icon name={projectStyle.icon} size="sm" /></span>}
        {!host.sidebar ? <select aria-label={t("Project session", "项目会话")} value={activeId ?? ""} onChange={event => selectSession(event.target.value)}>
          {!sessions.length && <option value="">{t("No project sessions", "还没有项目会话")}</option>}
          {sessions.map(session => <option key={session.actorId} value={session.actorId}>{titleFor(session)}</option>)}
        </select> : <strong title={activeId ?? undefined}>{title}</strong>}
        {!host.sidebar && canCreate && <IconButton icon="plus" label={newProjectLabel} disabled={loading} onClick={openNewProject} />}
        {!terminal && activeId && projection?.actorId === activeId && (projection.native || !projection.projectId) &&
          <ProjectBriefSettings key={activeId} brief={projection.brief} zh={zh} busy={sending}
            save={brief => sendPayload({ kind: "project.brief.update", ...brief })} />}
        {(hasDetails || nativeOverview) ? <Button className={styles.panelToggle} data-compact={nativeOverview || undefined} aria-expanded={panelOpen && !showThread}
          aria-label={panelTitle + (!nativeOverview && tasks.length ? ` · ${tasks.length}` : "")}
          aria-describedby={activityId} title={compactActivity ? panelTitle : activityText ?? undefined}
          data-attention={(nativeOverview ? needsAttention && !panelOpen : activity?.attention) || undefined} onClick={togglePanel}>
          <Icon name={nativeOverview ? "panelRight" : activity?.attention ? "chat" : "backgroundTasks"} size="sm" />
          <span id={activityId} className={styles.activityLabel} aria-live="polite">{compactActivity ? panelTitle : activityText ?? panelTitle}</span>
          {!nativeOverview && tasks.length > 0 && <span className={styles.progress}>{completed}/{tasks.length}</span>}
          {!nativeOverview && <Icon name={panelOpen && !showThread ? "chevronDown" : "chevron"} size="sm" />}
        </Button> : activity && <span className={styles.phase} role="status">{activityText}</span>}
      </header>
      {terminal && <article className={styles.terminalBanner} role="status">
        <div>
          <strong>{t("This project stopped", "这个项目已停止")}</strong>
          <p>{t("You can still read the history. To continue, start a new project in the same folder; old jobs will not restart.",
            "历史仍可查看。可以在同一目录新建项目继续，旧任务不会重跑。")}</p>
        </div>
        {canCreate && activeSummary?.workspace && activeSummary.environmentKind === "local" &&
          <Button onClick={() => {
            setRecovery({ title, path: activeSummary.workspace!, appearance: projectStyle ?? undefined });
            setNewProjectOpen(true);
          }}>{t("Start again in this folder", "在此目录重新开始")}</Button>}
      </article>}
      <div ref={thread} className={styles.thread} onScroll={event => {
        const el = event.currentTarget;
        following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
      }}>
        <div className={styles.messageLane}>
          {!timeline.length && <div className={styles.empty}>
            <strong>{loadFailed ? t("Could not load the project", "无法加载项目") : loading || (activeId && !projection) ? t("Loading project…", "正在加载项目…")
              : !activeId ? t("No project selected", "尚未打开项目") : t("What should we work on?", "想推进什么项目？")}</strong>
            {!loading && !activeId && (canCreate
              ? <Button type="button" onClick={openNewProject}>{newProjectLabel}</Button>
              : <p>{t("This host cannot create projects. Create a Coordinator session on the Kernel host.", "当前连接不支持新建项目。请在 Kernel 所在的设备上创建 Coordinator 会话。")}</p>)}
          </div>}
          {timeline.map(item => {
            const rows = linkedJobs?.get(item.seq);
            return <React.Fragment key={item.seq}>
              <article ref={item.seq === latestQuestion?.seq ? replyTarget : undefined}
                tabIndex={item.seq === latestQuestion?.seq ? -1 : undefined} className={styles.entry} data-coordinator-message={item.failure ? "error" : item.kind} data-kind={item.failure ? "error" : item.kind}>
                {item.failure ? <>
                  <strong>{t("Planning failed", "规划失败")}{item.repeats > 1 && <span className={styles.repeats}> ×{item.repeats}</span>}</strong>
                  {/HTTP 400\b/u.test(item.message) && <p>{t("The model provider rejected the request (HTTP 400). Check the configured model and provider.", "模型服务拒绝了请求（HTTP 400）。请检查所选模型与服务配置。")}</p>}
                  <details><summary>{t("Technical details", "技术详情")}</summary><p>{item.message}</p></details>
                </> : <MarkdownView source={item.message} resolveFileLink={item.kind === "reply"
                  ? href => resolveThreadLink(href, projection?.actorId === activeId ? projection : null, openJob) : undefined} />}
                {item.options && item.options.length > 0 && <div className={styles.actions}>{item.options.map((option, index) =>
                  <button key={index} type="button" disabled={!projection || sending || terminal}
                    onClick={() => void sendPayload({ kind: "project.message", text: option })}>{option}</button>)}</div>}
              </article>
              {rows && <MessageJobs rows={rows} anchor={item.kind === "user" ? "user" : "reply"} t={t} onOpen={openJob} />}
            </React.Fragment>;
          })}
          {inProgress && <div className={styles.turnLoading} role="status">
            <span className={styles.runningDots} aria-hidden="true"><i /><i /><i /><i /></span>
            <span>{t("Working…", "正在处理…")}</span>
          </div>}
        </div>
      </div>
      <div className={styles.composerDock}>
        <div className={styles.messageLane}>
          {projection?.notice && <p role="status" className={styles.composerNotice}>
            {projection.notice.message === "The turn failed. Check the project model or retry your message."
              ? t(projection.notice.message, "这轮处理失败。可以重试，或检查项目模型。") : projection.notice.message}
          </p>}
          <CoordinatorComposer value={input} onChange={value => {
            if (activeId) setDrafts(current => ({ ...current, [activeId]: value }));
          }}
            onSubmit={text => void handleSubmit(text)}
            label={t("Project instruction", "项目指令")}
            submitLabel={t("Send", "发送")}
            placeholder={t("Message Coordinator…", "给 Coordinator 发消息…")}
            leading={projection && (host.openPluginCenter || canAddMaterial) ? (
              <Menu label={t("Add context", "添加上下文")} icon="plus">
                {canAddMaterial && <MenuItem icon="files" onClick={openMaterial}>
                  {t("Add project material…", "添加项目资料…")}
                </MenuItem>}
                {host.openPluginCenter && <MenuItem icon="plugin" onClick={() => host.openPluginCenter?.("mcp")}>
                  {t("Manage MCP servers…", "管理 MCP 服务…")}
                </MenuItem>}
              </Menu>
            ) : undefined}
            model={host.config?.models && projection?.actorId === activeId && (
              <ProjectModelMenu key={activeId} config={host.config} zh={zh}
                profile={getSessionModelProfile(projection) ?? "default"}
                disabled={sending || terminal || projection.phase === "active"} select={selectProjectModel} />
            )}
            disabled={!projection || sending || terminal} />
        </div>
      </div>
    </section>
  );
  const workerThread = (agent: typeof agents[number]) => agentId === agent.id && <div className={styles.agentConversation} role="region"
      aria-label={t(`Conversation with ${agent.label}`, `与 ${agent.label} 的对话`)}>
      {agentLoadFailed && <p role="alert">{t("Could not load agent history.", "无法加载 Agent 历史。")}</p>}
      {workerHistory.length ? <ol className={styles.agentTranscript}>{workerHistory.map(row =>
        <li key={row.key} data-author={row.user ? "user" : "worker"}><MarkdownView source={row.message} /></li>)}</ol>
        : !agentLoadFailed && <p>{worker ? t("No messages yet.", "还没有消息。") : t("Loading…", "正在加载…")}</p>}
      {!agent.archived && agent.mode === "worker" && <>
        <CoordinatorComposer value={agentDraft} onChange={setAgentDraft} onSubmit={text => void sendToSelectedAgent(text)}
          label={t("Message this agent", "给此 Agent 发消息")}
          placeholder={t(`Message ${agent.label}…`, `给 ${agent.label} 发消息…`)}
          submitLabel={t("Send to agent", "发送给 Agent")} disabled={sending || terminal} />
        {liveStatusOf(agent) === "ACTIVE" && agentDraft.trim().length > 0 && <div className={styles.actions}>
          <button type="button" disabled={sending} onClick={() => void sendToSelectedAgent(agentDraft.trim(), "steer")}>
            {t("Steer active turn", "实时纠偏 (Steer)")}
          </button>
        </div>}
      </>}
    </div>;
  const workerTools = (agent: typeof agents[number]) => {
    const liveStatus = liveStatusOf(agent);
    const nodeUsage = projection?.actorTree?.nodes[agent.id]?.actor.usage;
    const agentTok = nodeUsage ? nodeUsage.input_tokens + nodeUsage.output_tokens : 0;
    const wtDiff = projection?.worktreeDiffs[agent.id];
    return <details className={styles.workerTools} key={agent.id}>
      <summary>{t("Agent details", "执行者详情")} · {actorStatus(liveStatus)}{agent.worktree && !agent.worktreeApplied && !agent.worktreeCleaned && t(" · Unapplied worktree", " · 工作树未合入")}</summary>
      <p className={styles.panelMeta}>
        {agent.harness} · {agent.mode}{agent.modelProfile && ` · ${agent.modelProfile}`}{agentTok > 0 && ` · ${formatTok(agentTok)} tok`}
      </p>
      {agent.stallReason && <p className={styles.stallBadge}>{t("Stalled", "疑似卡住")}: {agent.stallReason}</p>}
      {agent.worktree && <code className={styles.panelMeta}>{agent.worktree}{agent.worktreeApplied ? ` (${t("applied", "已合入")})` : ""}</code>}
      <div className={styles.actions}>
        {liveStatus === "ACTIVE" && <button type="button" disabled={sending}
          onClick={() => void sendPayload({ kind: "project.agent.stop", actor_id: agent.id })}>{t("Stop", "停止")}</button>}
        {agent.worktree && !agent.worktreeCleaned && <>
          <button type="button" disabled={sending}
            onClick={() => void sendPayload({ kind: "project.agent.worktree", actor_id: agent.id, action: "diff" })}>{t("Diff", "查看差异")}</button>
          {!agent.worktreeApplied && <button type="button" disabled={sending}
            onClick={() => void sendPayload({ kind: "project.agent.worktree", actor_id: agent.id, action: "apply" })}>{t("Apply", "合入")}</button>}
          <button type="button" disabled={sending}
            onClick={() => void sendPayload({ kind: "project.agent.worktree", actor_id: agent.id, action: "cleanup" })}>{t("Clean up", "清理")}</button>
        </>}
      </div>
      {wtDiff && <details>
        <summary>{t("Worktree diff", "工作树差异")} ({wtDiff.changedFiles.length})</summary>
        {wtDiff.diffStat && <p className={styles.panelMeta}>{wtDiff.diffStat}</p>}
        {wtDiff.patch && <pre className={styles.worktreePatch}>{wtDiff.patch}</pre>}
      </details>}
    </details>;
  };
  const approval = (trap: typeof traps[number]) => <article className={styles.task} key={trap.trap_id}>
    <strong>{t("Approval required", "需要批准")}</strong>
    <p>{trap.resource}:{trap.action}</p>
    <div className={styles.actions}>
      <button type="button" disabled={terminal} onClick={() => void handleRef.current?.approveTrap(trap.trap_id)}>{t("Approve", "批准")}</button>
      <button type="button" disabled={terminal} onClick={() => void handleRef.current?.denyTrap(trap.trap_id)}>{t("Deny", "拒绝")}</button>
    </div>
  </article>;
  const question = latestQuestion && <article className={styles.task}>
    <strong>{t("Waiting for input", "等你回复")}</strong>
    <p>{latestQuestion.question}</p>
    <Button onClick={() => {
      closePanel();
      replyTarget.current?.focus();
    }}>{t("Go to question", "回到问题")}</Button>
  </article>;
  const showProjectViews = nativeOverview;
  const renderOverview = (content: (query: string) => React.ReactNode) => showProjectViews && activeId
    ? <ProjectContext key={activeId} projectId={activeId} documents={documents} onClose={closePanel} t={t}
        userDocuments={projection?.userDocuments} onAdd={openMaterial}
        memory={projection?.actorId === activeId && <ProjectMemory key={activeId} project={projection} t={t} busy={sending}
          send={payload => handleRef.current?.actorId === activeId ? sendPayload(payload) : Promise.resolve(false)} />}
        artifacts={projection && <VerifiedArtifacts key={projection.actorId} project={projection} client={client} t={t} />}
        revealPath={materialTarget?.actorId === activeId ? materialTarget.path : undefined}
        onRevealed={() => setMaterialTarget(undefined)}>{content}</ProjectContext>
    : content("");
  const taskPanel = focusedAgent ? (
    <aside className={`${styles.panel} ${styles.workerPanel}`} aria-label={panelTitle}>
      <header>
        <IconButton icon="back" label={t("Back to project", "返回项目概览")} onClick={showOverview} />
        <strong title={focusedAgent.label}>{focusedAgent.label}</strong>
        <IconButton icon="close" label={nativeOverview ? t("Close overview", "关闭概览") : t("Close tasks", "关闭任务面板")} onClick={closePanel} />
      </header>
      {traps.filter(trap => trap.actor_id === focusedAgent.id).map(approval)}
      {workerTools(focusedAgent)}
      {activeId && focusedAgent.worktree && !focusedAgent.worktreeCleaned && host.pluginService &&
        <ProjectThreadGit key={activeId + ":" + focusedAgent.id} projectId={activeId} workerId={focusedAgent.id}
          service={host.pluginService} open={host.bridge.openExternal} t={t} onGate={gate => {
            const key = activeId + ":" + focusedAgent.id;
            setPullGates(current => {
              const next = { ...current };
              if (gate) next[key] = { ...gate, expires: Date.now() + 5 * 60_000 };
              else delete next[key];
              return next;
            });
          }} />}
      <JobDetails jobs={focusedJob ? [focusedJob] : focusedAgent.jobs} focusJob={focusedJob ? jobTarget : undefined} t={t}
        summaryVisible={!focusedJob || !workerHistory.some(row => !row.user && row.message === focusedJob.summary)}
        busy={sending} onAccept={jobId => {
          if (activeId && handleRef.current?.actorId === activeId) void sendPayload({
            kind: "project.job.accept", actor_id: focusedAgent.id, job_id: jobId,
          });
        }} />
      {workerThread(focusedAgent)}
    </aside>
  ) : (
      <aside className={styles.panel} aria-label={panelTitle}>
        {!showProjectViews && <header><strong>{panelTitle}</strong><IconButton icon="panelRight" label={nativeOverview ? t("Close overview", "关闭概览") : t("Close tasks", "关闭任务面板")} onClick={closePanel} /></header>}
        {renderOverview(query => <>
        <ProjectThreads suggestions={showProjectViews ? projection?.suggestedThreads : undefined} busy={sending}
          decide={(id, action) => {
            if (activeId && handleRef.current?.actorId === activeId) void sendPayload({ kind: "project.suggestion.decide", id, action });
          }}
          query={query} agents={projection?.native ? visibleAgents : []} traps={traps} approval={approval}
          question={question} statusOf={liveStatusOf} t={t} pullOf={actorId => {
            const entry = pullGates[activeId + ":" + actorId];
            return entry && entry.expires > Date.now() && !projection?.agents[actorId]?.worktreeCleaned ? entry : undefined;
          }} open={actorId => {
            if (!activeId || activeId !== projection?.actorId) return;
            setJobTarget(undefined);
            setSelectedAgent({ projectId: activeId, actorId });
          }} />
        {pendingChanges > 0 && <p className={styles.panelSection}>{t(`${pendingChanges} unapplied worktree${pendingChanges === 1 ? "" : "s"}`, `${pendingChanges} 个未合入工作树`)}</p>}
        {projection?.native && tasks.length > 0 && <h3 className={styles.panelSection}>{t("Tasks", "任务")} · {completed}/{tasks.length}</h3>}
        {tasks.map(task => <article className={styles.task} key={task.id}>
          <div className={styles.taskHead}><strong title={task.id}>{task.title ?? task.id}</strong><span>{
            ({ open: t("Open", "待开始"), in_progress: t("Running", "执行中"), blocked: t("Blocked", "受阻"), cancelled: t("Cancelled", "已取消"),
              running: t("Running", "运行中"), pending: t("Pending", "待处理"), done: t("Done", "已完成"), failed: t("Failed", "失败") } as Record<string, string>)[task.status] ?? task.status
          }</span></div>
          {task.description && <p>{task.description}</p>}
          {Boolean(priorityLabel(task.priority) || task.agentIds?.length || task.dependsOn?.length) && <p className={styles.panelMeta}>
            {[priorityLabel(task.priority), task.agentIds?.map(id => projection?.agents[id]?.label ?? id).join(", "),
              task.dependsOn?.length ? t(`Depends on ${task.dependsOn.join(", ")}`, `依赖 ${task.dependsOn.join("、")}`) : null].filter(Boolean).join(" · ")}
          </p>}
          {Boolean(task.notes?.length || task.references?.length) && <details>
            <summary>{t("Notes and references", "备注与成果")}</summary>
            {task.notes?.map((note, index) => <p key={index}>{note}</p>)}
            {task.references?.map((ref, index) => <code key={index}>{ref}</code>)}
          </details>}
          {Boolean(task.worktreePath || task.changedFiles.length > 0 || task.lastFailures?.length) && <details>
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
        {projection?.native && <>
          {archivedAgents.length > 0 && <details className={styles.task}>
            <summary>{t(`Archived agents (${archivedAgents.length})`, `已归档 Agent (${archivedAgents.length})`)}</summary>
            {archivedAgents.map(agent => <div key={agent.id}>
              <p className={styles.panelMeta}>{agent.label} · {agent.mode}</p>
              <JobDetails jobs={agent.jobs} t={t} />
            </div>)}
          </details>}
          {projection.workerNotices.length > 0 && <details className={styles.threadGroup}><summary>{t("Agent notifications", "Agent 通知")}</summary>
          {projection.workerNotices.slice(-20).reverse().map(notice => <article className={styles.task} key={notice.seq}>
            <strong>{projection.agents[notice.actorId]?.label ?? notice.actorId} · {actorStatus(notice.status)}</strong>
            <p>{notice.message}</p>
          </article>)}
          </details>}
          {constraints.length > 0 && <>
            <h3 className={styles.panelSection}>{t("Active constraints", "生效约束")}</h3>
            {constraints.map(row => <article className={styles.task} key={`${row.scope}:${row.key}`}>
              <div className={styles.taskHead}>
                <strong>{row.key} · {row.scope}</strong>
                <button type="button" disabled={sending} onClick={() => void sendPayload({ kind: "project.message", text: `/constraint remove ${row.scope} ${row.key}` })}>
                  {t("Remove", "移除")}
                </button>
              </div>
              <p>{row.text}</p>
            </article>)}
          </>}
          {totalTok > 0 && <details className={styles.threadGroup}>
            <summary>{t("Usage", "用量")}</summary>
            <div className={styles.usageBar}>
            {t("Tokens", "Token")}: {formatTok(totalTok)} · Coordinator {Math.round((coordTok / totalTok) * 100)}% ({formatTok(coordTok)}) · Workers {Math.round((workerTok / totalTok) * 100)}% ({formatTok(workerTok)})
            </div>
          </details>}
        </>}
        </>)}
      </aside>
  );
  return <div className={styles.shell} data-panel-open={panelOpen}>
    {host.sidebar && createPortal(sessionsNav, host.sidebar.mount)}
    {canAddMaterial && activeId && materialEditor === activeId && projection &&
      <ProjectMaterialDialog key={activeId} documents={projection.documents} busy={sending} t={t}
        save={(title, content) => sendPayload({ kind: "project.material.add", title, content })}
        onClose={path => {
          setMaterialEditor(undefined);
          if (path) { showOverview(); setMaterialTarget({ actorId: activeId, path }); setSidebarOpen(true); }
        }} />}
    {newProjectOpen && canCreate && <NewProjectDialog host={host} projects={sessions} zh={zh} initial={recovery}
      onClose={() => setNewProjectOpen(false)} onCreate={createProject} onOpenExisting={openExisting} />}
    <SplitPane primary={conversation} secondary={panelOpen ? taskPanel : undefined}
      label={t("Resize task panel", "调整任务面板宽度")} min={45} max={showThread ? 68 : 78} value={showThread ? threadWidth : conversationWidth} onChange={showThread ? setThreadWidth : setConversationWidth} />
  </div>;
}

export const coordinatorUi: AgentUiPlugin = {
  id: "builtin:duya-coordinator",
  name: "Coordinator",
  View: CoordinatorProjectView,
};

export default coordinatorUi;
