import React, { useContext, useEffect, useMemo, useState } from "react";
import type { SessionProjection } from "../../presentation/projection.js";
import { getAgentCommands, isSessionRunning } from "../../presentation/index.js";
import { Button, Icon, Menu, MenuItem, type IconName } from "@duya/ui/primitives";
import { latestRequestContext } from "../../presentation/context-usage.js";
import { ContextUsageDetails, McpInventoryContext, observedRuleFiles } from "./context-usage";
import { isArtifactEntry } from "../../protocol.js";
import { workspaceFilePath } from "./workspace-file-path";
import { pullDescription, pullTone, useSessionGit, type GitSummary } from "./session-git";
import { projectSubagentTasks } from "../../presentation/subagents.js";
import { subagentStatusLabel } from "../subagent-task-card";
import { inboxStatusLabel } from "./runtime/inbox-items";
import { useBackgroundJobs } from "./runtime/use-background-jobs";
import type { ProcessJobSession } from "../extensions/types";
import styles from "./session-rail.module.css";

function RailSection({ name, title, preview, open, onToggle, children, actions }: {
  name: string; title: string; preview?: string | number; open: boolean; onToggle(open: boolean): void; children: React.ReactNode; actions?: React.ReactNode;
}) {
  return <details open={open} data-session-tail-section={name}
    onToggle={event => { const next = event.currentTarget.open; if (next !== open) onToggle(next); }}>
    <summary><span>{title}<Icon name={open ? "chevronDown" : "chevron"} size="sm" /></span>
      {!open && preview !== undefined && <small>{preview}</small>}
    </summary>
    {open && actions && <div className={styles.headerActions} role="group" aria-label={title}>{actions}</div>}
    {open && <div className={styles.sectionBody}>{children}</div>}
  </details>;
}

const preference = "duya.coding.session-tail.v1";
const defaultSections = { pending: true, environment: true, context: true, connectors: true, subagents: true, background: true, outputs: false, changes: false };
type Section = keyof typeof defaultSections;
function loadSections() {
  try {
    const raw = JSON.parse(localStorage.getItem(preference) ?? "{}") as Partial<typeof defaultSections>;
    return { ...defaultSections, ...Object.fromEntries(Object.entries(raw).filter(([key, val]) =>
      Object.hasOwn(defaultSections, key) && typeof val === "boolean")) };
  } catch { return defaultSections; }
}

function ActivityRow({ icon, label, status, tone, onClick }: {
  icon: IconName; label: string; status: string; tone?: "waiting" | "failed" | "running"; onClick?: () => void;
}) {
  const content = <><Icon name={icon} size="sm" /><span title={label}>{label}</span>
    <small data-activity-tone={tone}>{status}</small></>;
  return onClick ? <button type="button" className={styles.activityRow + " " + styles.linkRow} onClick={onClick}>{content}</button>
    : <p className={styles.activityRow}>{content}</p>;
}

interface SessionRailProps {
  projection: SessionProjection; workspace?: string | null; branch: string | null; locale: string;
  onRun?: (name: string, argument: string) => Promise<void>;
  openWorkspaceFiles?: () => void;
  openFile?: (path: string) => void; openChanges?: () => void;
  openChild?: (actorId: string) => void; openJob?: (id?: string) => void;
  focusPending?: (key: string) => void; canFocusApproval?: boolean; processJobSession?: ProcessJobSession;
}

// Ignore ephemeral streaming token deltas since SessionRail only reflects durable session state.
function areSessionRailPropsEqual(prev: SessionRailProps, next: SessionRailProps): boolean {
  if (prev === next) return true;
  if (
    prev.workspace !== next.workspace ||
    prev.branch !== next.branch ||
    prev.locale !== next.locale ||
    prev.onRun !== next.onRun ||
    prev.openFile !== next.openFile ||
    prev.openWorkspaceFiles !== next.openWorkspaceFiles ||
    prev.openChanges !== next.openChanges ||
    prev.openChild !== next.openChild ||
    prev.openJob !== next.openJob ||
    prev.focusPending !== next.focusPending ||
    prev.canFocusApproval !== next.canFocusApproval ||
    prev.processJobSession !== next.processJobSession
  ) return false;
  const a = prev.projection;
  const b = next.projection;
  if (a === b) return true;
  return (
    a.actorId === b.actorId &&
    a.status === b.status &&
    a.turnStatus === b.turnStatus &&
    a.actor?.environment === b.actor?.environment &&
    a.entries === b.entries &&
    a.pendingTraps === b.pendingTraps &&
    a.pendingInteraction === b.pendingInteraction &&
    a.backgroundInteraction === b.backgroundInteraction &&
    a.actorTree === b.actorTree
  );
}

export const SessionRail = React.memo(function SessionRail({ projection, workspace, branch, locale, onRun, openFile, openWorkspaceFiles, openChanges, openChild, openJob, focusPending, canFocusApproval = true, processJobSession }: SessionRailProps) {
  const [error, setError] = useState("");
  const [pathMessage, setPathMessage] = useState("");
  const [sections, setSections] = useState(loadSections);
  const [summary, setSummary] = useState<GitSummary>();
  const [showEarlier, setShowEarlier] = useState(false);
  const loadMcp = useContext(McpInventoryContext);
  const [connectors, setConnectors] = useState<Awaited<ReturnType<NonNullable<typeof loadMcp>>>>();
  const git = useSessionGit();
  const loadGit = git?.load;
  const running = isSessionRunning(projection);
  const zh = locale.toLowerCase().startsWith("zh");
  const t = (en: string, cn: string) => zh ? cn : en;
  const binding = projection.actor?.environment;
  const environment = binding?.environment;
  const environmentLabel = environment?.kind === "local" ? t("This computer", "这台电脑") : environment?.id;
  const roots = useMemo(
    () => binding?.workspace.roots.map(root => root.path) ?? (workspace ? [workspace] : []),
    [binding, workspace],
  );
  const usage = useMemo(() => latestRequestContext(projection.entries), [projection.entries]);
  const ruleFiles = useMemo(() => observedRuleFiles(projection.entries), [projection.entries]);
  const compact = useMemo(
    () => Boolean(onRun && getAgentCommands({ entries: projection.entries }).some(command => command.name === "compact" && !command.clientAction)),
    [onRun, projection.entries],
  );
  const artifacts = useMemo(
    () => [...new Map(projection.entries.flatMap(entry =>
      isArtifactEntry(entry.data) ? [[entry.data.artifactId, entry.data] as const] : [])).values()].reverse(),
    [projection.entries],
  );
  const prs = git?.saved[projection.actorId];
  const pullRequests = prs?.pulls ?? [];
  const hasPulls = pullRequests.length > 0;
  const earlier = pullRequests.slice(1);
  const activeBranch = summary?.branch ?? branch;
  const changeCount = summary?.git && summary.count > 0 ? `${summary.count}${summary.truncated ? "+" : ""}` : undefined;
  const approvals = useMemo(
    () => projection.pendingTraps.filter(trap => trap.kind === "permission_approval" && trap.status === "OPEN"),
    [projection.pendingTraps],
  );
  const questions = useMemo(
    () => [...new Set([projection.pendingInteraction?.id, projection.backgroundInteraction?.id].filter((id): id is string => Boolean(id)))],
    [projection.pendingInteraction, projection.backgroundInteraction],
  );
  const children = useMemo(() => projectSubagentTasks(projection).sort((a, b) =>
    Number(b.state === "running" || b.state === "waiting") - Number(a.state === "running" || a.state === "waiting")),
  [projection.actorTree, projection.entries, projection.actorId]);
  const jobs = useBackgroundJobs(projection, processJobSession);
  const todoCount = approvals.length + questions.length;


  function toggle(name: Section, open: boolean) {
    setSections(previous => ({ ...previous, [name]: open }));
    try {
      const old = loadSections();
      localStorage.setItem(preference, JSON.stringify({ ...old, [name]: open }));
    } catch { /* disclosure stays usable without persistence */ }
  }
  function copyValue(value: string, success: string, failure: string) {
    if (!navigator.clipboard?.writeText) { setPathMessage(failure); return; }
    void navigator.clipboard.writeText(value).then(() => setPathMessage(success), () => setPathMessage(failure));
  }

  const section = (name: Section, title: string, preview: string | number | undefined, children: React.ReactNode, actions?: React.ReactNode) =>
    <RailSection name={name} title={title} preview={preview} open={sections[name]} actions={actions}
      onToggle={open => toggle(name, open)}>{children}</RailSection>;

  useEffect(() => {
    if (!loadMcp) return;
    let live = true;
    void loadMcp().then(items => { if (live) setConnectors(items); },
      () => { if (live) setConnectors(undefined); });
    return () => { live = false; };
  }, [loadMcp, sections.connectors]);

  useEffect(() => {
    if (!loadGit) return;
    let live = true;
    const update = (pulls: boolean) => { void loadGit(projection.actorId, pulls).then(value => {
      if (live && value) {
        setSummary(previous => ({ ...previous, ...value, ...(pulls || !value.git ? { repository: value.repository } : {}) }));
      }
    }, () => {}); };
    // Discover content before deciding whether to render the section. Poll GitHub
    // only while the disclosure is open; a collapsed section still gets local counts.
    update(!running && (sections.changes || !hasPulls));
    const timer = setInterval(() => { if (!document.hidden) update(!running && sections.changes); }, 60_000);
    return () => { live = false; clearInterval(timer); };
  }, [loadGit, projection.actorId, sections.changes, running, hasPulls]);

  return <div className={styles.rail} data-duya-session-tail>
    {todoCount > 0 && section("pending", t("Needs attention", "待处理"), todoCount, <>
      {approvals.map(trap => <ActivityRow key={trap.trap_id} icon="check" label={t("Tool approval", "工具审批")}
        status={trap.actor_id === projection.actorId ? t("Needs approval", "待批准") : t("Child Agent", "子 Agent")}
        tone="waiting" onClick={canFocusApproval && focusPending ? () => focusPending(`approval:${trap.trap_id}`) : undefined} />)}
      {questions.map(id => <ActivityRow key={id} icon="chat" label={t("Agent question", "Agent 提问")}
        status={t("Needs an answer", "待回答")} tone="waiting" onClick={focusPending && (() => focusPending(`question:${id}`))} />)}
    </>)}
    {(environmentLabel || roots.length > 0 || activeBranch) && section("environment", t("Environment", "运行环境"), roots[0]?.split(/[\\/]/u).filter(Boolean).at(-1) ?? environmentLabel, <>
      {environmentLabel && <p className={styles.environmentRow}><Icon name="computer" size="sm" /><span>{environmentLabel}</span></p>}
      {roots.map((path, index) => {
        const displayPath = environment?.kind === "local" ? path.replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/u, "~") : path;
        const parentPath = displayPath.includes("/") ? displayPath.slice(0, displayPath.lastIndexOf("/")) || "/" : "";
        const folder = path.split(/[\\/]/u).filter(Boolean).at(-1) || path;
        return <Menu key={path} label={t("Folder actions: ", "文件夹操作：") + folder}
          placement="bottom-start" triggerClassName={styles.workspaceRow} panelClassName={styles.workspaceMenu}
          trigger={<><Icon name="folder" size="sm" /><span title={path}>{folder}{parentPath && <small> · {parentPath}</small>}</span><Icon name="chevronDown" size="sm" /></>}>
          {environment?.kind === "local" && index === 0 && summary?.canRevealWorkspace && git && <MenuItem
            onClick={() => void git.revealWorkspace(projection.actorId).catch(() => setPathMessage(t("Could not open the folder.", "无法打开文件夹。")))}>
            {t("Show in file manager", "在文件管理器中打开")}
          </MenuItem>}
          {index === 0 && summary?.repository && git && /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i.test(summary.repository) &&
            !/\/\.\.?$/u.test(summary.repository) && <MenuItem onClick={() => git.open(`https://github.com/${summary.repository}`)}>
              {t("Open repository on GitHub", "在 GitHub 打开仓库")}
            </MenuItem>}
          {index === 0 && openWorkspaceFiles && <MenuItem onClick={openWorkspaceFiles}>
            {t("Show workspace files", "查看工作区文件")}
          </MenuItem>}
          <MenuItem onClick={() => copyValue(path, t("Path copied.", "已复制路径。"), t("Could not copy the path.", "无法复制路径。"))}>
            {t("Copy path", "复制路径")}
          </MenuItem>
        </Menu>;
      })}
      {activeBranch && <Menu label={t("Branch actions: ", "分支操作：") + activeBranch}
        placement="bottom-start" triggerClassName={styles.workspaceRow} panelClassName={styles.workspaceMenu}
        trigger={<><Icon name="branch" size="sm" /><span>{activeBranch}</span></>}>
        <MenuItem onClick={() => copyValue(activeBranch, t("Branch name copied.", "已复制分支名。"), t("Could not copy the branch name.", "无法复制分支名。"))}>
          {t("Copy branch name", "复制分支名")}
        </MenuItem>
      </Menu>}
      {pathMessage && <small role="status">{pathMessage}</small>}
    </>)}
    {(usage || ruleFiles.length > 0 || compact) && section("context", t("Context", "上下文"), usage?.percent === undefined ? undefined : `${usage.percent}%`, <>
      <ContextUsageDetails usage={usage} locale={locale} ruleFiles={ruleFiles} compactView registeredTools={connectors?.reduce((sum, server) => sum + server.toolNames.length, 0)} />
      {compact && <div className={styles.sectionAction}><Button className={styles.compactAction} disabled={running} onClick={() => {
        setError("");
        void onRun?.("compact", "").catch(error => setError(error instanceof Error ? error.message : String(error)));
      }}>{t("Compact session", "压缩会话")}</Button></div>}
      {error && <p role="alert">{error}</p>}
    </>)}
    {!!connectors?.length && section("connectors", t("Connectors", "连接器"), connectors.length, <>
      {connectors.map(server => <p key={server.id} title={server.id}><Icon name="plugin" size="sm" /><span>{server.id}</span></p>)}
    </>)}
    {children.length > 0 && section("subagents", t("Subagents", "子 Agent"), children.length, <>
      {children.slice(0, 8).map(task => <ActivityRow key={task.actorId} icon="branch" label={task.name || task.role}
        status={subagentStatusLabel(task.state, zh)}
        tone={task.state === "budget_exhausted" ? "failed" : task.state === "running" || task.state === "waiting" || task.state === "failed" ? task.state : undefined}
        onClick={openChild && (() => openChild(task.actorId))} />)}
      {children.length > 8 && openJob && <Button onClick={() => openJob()}>{t("View all tasks", "查看全部任务")}</Button>}
    </>)}
    {jobs.length > 0 && section("background", t("Background tasks", "后台任务"), jobs.length, <>
      {jobs.slice(0, 8).map(item => <ActivityRow key={item.id} icon="terminal" label={item.command?.split("\n")[0]?.slice(0, 140) || item.label}
        status={inboxStatusLabel(item.status, zh)}
        tone={item.status === "timed_out" || item.status === "failed" ? "failed" : item.status === "running" ? "running" : undefined}
        onClick={openJob && (() => openJob(item.id))} />)}
      {jobs.length > 8 && openJob && <Button onClick={() => openJob()}>{t("View all tasks", "查看全部任务")}</Button>}
    </>)}
    {!!artifacts.length && section("outputs", t("Outputs", "产出"), artifacts.length, <>
      {artifacts.slice(0, 20).map(item => {
        const path = item.path && workspaceFilePath(item.path, workspace ?? "");
        const label = item.title ?? item.path ?? item.artifactId;
        const content = <><Icon name="file" size="sm" /><span>{label}</span></>;
        return path && openFile ? <button key={item.artifactId} type="button" className={styles.linkRow} title={label}
          onClick={() => openFile(path)}>{content}</button> : <p key={item.artifactId} title={label}>{content}</p>;
      })}
    </>)}
    {(changeCount !== undefined || hasPulls) && section("changes", t("Changes", "改动"), changeCount !== undefined ? zh ? `${changeCount} 个文件` : `${changeCount} files`
      : hasPulls ? (zh ? `${pullRequests.length} 个拉取请求` : `${pullRequests.length} pull request${pullRequests.length === 1 ? "" : "s"}`) : undefined, <>
      {changeCount !== undefined && <div role="group" aria-label={t("Local changes", "本地改动")}>
      {(() => {
        const label = t(`${changeCount} files`, `${changeCount} 个文件`);
        const folder = workspace?.split(/[\\/]/u).filter(Boolean).at(-1);
        const content = <><Icon name="squareDiff" size="sm" /><span className={styles.changeFiles} title={folder ?? label}>{folder ?? label}</span>
          <span className={styles.stats} title={label}><span>+{summary?.added}</span><span>−{summary?.removed}</span></span></>;
        return openChanges ? <button className={styles.changeHeader} type="button"
          aria-label={t("Review changed files", "查看已改文件") + ` · ${label}`} onClick={openChanges}>{content}</button>
          : <div className={styles.changeHeader}>{content}</div>;
      })()}
      </div>}
      {summary?.prStatus === "unavailable" && <p className={styles.muted}>{t("GitHub status unavailable. Previously found PRs are kept.", "无法刷新 GitHub 状态，保留上次查到的 PR。")}</p>}
      {hasPulls && <div role="group" aria-label={t("Pull requests", "拉取请求")} className={styles.prGroup}>
      {pullRequests.slice(0, showEarlier ? pullRequests.length : 1).map(pr => (
        <div className={styles.prItem} key={pr.repo + ":" + pr.number}>
          <button type="button" className={styles.prRow} onClick={() => git?.open(pr.url)} title={pr.title}>
            <span data-pr-state={pullTone(pr)} role="img" aria-label={pullDescription(pr, zh)} title={pullDescription(pr, zh)}>
              <Icon name="branch" size="sm" />
            </span>
            <span><strong>{pr.title || `#${pr.number}`}</strong>
              <span className={styles.prMeta}>
                <small title={`${pr.repo} #${pr.number}`}>{pr.repo.split("/").at(-1)} #{pr.number}</small>
                {pr.additions !== undefined && pr.deletions !== undefined && <span className={styles.stats}
                  aria-label={t("Pull request line changes", "PR 增删行数")}><span>+{pr.additions}</span><span>−{pr.deletions}</span></span>}
              </span>
            </span>
          </button>
          <Menu label={t("Pull request actions #", "拉取请求操作 #") + pr.number} placement="bottom-end">
            <MenuItem onClick={() => git?.open(pr.url)}>{t("Open pull request on GitHub", "在 GitHub 打开 PR")}</MenuItem>
            <MenuItem onClick={() => copyValue(pr.url, t("PR link copied.", "已复制 PR 链接。"), t("Could not copy the link.", "无法复制链接。"))}>
              {t("Copy PR link", "复制 PR 链接")}
            </MenuItem>
          </Menu>
        </div>
      ))}
      {!!earlier.length && <button type="button" className={styles.linkRow} aria-expanded={showEarlier}
        onClick={() => setShowEarlier(open => !open)}><Icon name={showEarlier ? "chevronDown" : "chevron"} size="sm" />
        {t(`${earlier.length} earlier pull request(s)`, `${earlier.length} 条更早的 PR`)}
      </button>}
      </div>}
    </>)}
  </div>;
}, areSessionRailPropsEqual);
