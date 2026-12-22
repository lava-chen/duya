import React, { useEffect, useState } from "react";
import type { HostContext } from "@duya/ui";
import { Button, Icon, Select } from "@duya/ui/primitives";
import styles from "./published-files.module.css";

type Port = NonNullable<HostContext["pluginService"]>;
type Translate = (cn: string, en: string) => string;
type Preview = { workspace: string; modelLabel: string; endpoint: string; local: boolean; approval: unknown; replacesWorkspace?: string; autoPublish?: boolean };
type State = "projects" | "unconfigured" | "paused" | "waiting" | "scheduled" | "running" | "review" | "error";
type Project = { id: string; path: string; entries: number; lastSuccess: number | null; nextCheck: number | null;
  state: "review" | "running" | "waiting" | "paused" | "model" | "failed" | "busy" | "done" };
type Status = { projects?: Project[]; enabled?: boolean; failed?: boolean; state: State; workspace?: string; scopeId?: string; lastSuccess?: number; nextCheck?: number; reason?: string;
  availableWorkspaces?: string[]; modelLabel?: string; autoPublish?: boolean };
const states = new Set<State>(["projects", "unconfigured", "paused", "waiting", "scheduled", "running", "review", "error"]);
function parse(value: unknown): Status | undefined {
  if (!value || typeof value !== "object" || !states.has((value as Status).state)) return;
  return value as Status;
}
const folderName = (path: string) => path.split(/[/\\]/).filter(Boolean).pop() || path;

export function DreamingOnboarding({ scopeId, openScope, port, locale, chooseDirectory, onChanged, openReview, openSettings }: {
  scopeId: string; openScope(id: string): void; port: Port; locale: string; chooseDirectory?: () => Promise<string | null>; onChanged(): void;
  openReview(scopeId: string): void; openSettings?: () => void;
}) {
  const t: Translate = (cn, en) => locale.toLowerCase().startsWith("zh") ? cn : en;
  const [status, setStatus] = useState<Status>();
  const [workspace, setWorkspace] = useState("");
  const [preview, setPreview] = useState<Preview>();
  const [publish, setPublish] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"load" | "action" | "preview">();
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let live = true, pending = false;
    async function load() {
      if (pending) return;
      pending = true;
      try {
        const value = parse(await port("onboarding-status"));
        if (live && value) {
          setStatus(value);
          setError(previous => previous === "load" ? undefined : previous);
        }
      } catch {
        if (live) setError(previous => previous ?? "load");
      } finally { pending = false; }
    }
    void load();
    const timer = setInterval(() => { if (!document.hidden) void load(); }, 8_000);
    return () => { live = false; clearInterval(timer); };
  }, [port, revision, busy]);
  async function prepare(path: string) {
    setWorkspace(path); setPreview(undefined); setPublish(path === status?.workspace && status?.autoPublish === true);
    try {
      const value = await port("onboarding-preview", { workspace: path }) as Preview;
      if (!value || !value.workspace || !value.modelLabel || !value.endpoint || value.approval == null) throw new Error();
      if (typeof value.autoPublish === "boolean") setPublish(value.autoPublish);
      setPreview(value);
    } catch { setError("preview"); }
  }
  async function select(path: string) {
    if (!path || busy) return;
    setBusy(true); setError(undefined);
    try { await prepare(path); } finally { setBusy(false); }
  }
  async function choose() {
    if (!chooseDirectory || busy) return;
    setBusy(true); setError(undefined);
    try {
      const path = await chooseDirectory();
      if (path) await prepare(path);
    } catch { setError("action"); }
    finally { setBusy(false); }
  }
  async function change(op: "start" | "pause" | "revoke", path: string) {
    if (busy || (op === "start" && !preview)) return;
    setBusy(true); setError(undefined);
    try {
      const value = parse(await port("onboarding-" + op, op === "start"
        ? { workspace: preview!.workspace, approval: preview!.approval, autoPublish: publish } : { workspace: path }));
      if (value) setStatus(value);
      setWorkspace(""); setPreview(undefined); setPublish(false); setConfirmRevoke(false);
      setRevision(n => n + 1);
      onChanged();
    } catch { setError("action"); }
    finally { setBusy(false); }
  }
  if (!status && !error) return null;
  if (status?.state === "projects") {
    const projects = status.projects ?? [];
    const labels = {
      review: t("待审核", "Needs review"), running: t("正在整理", "Reflecting"),
      model: t("请在 Coding 设置中检查模型", "Check model in Coding settings"),
      busy: t("等待前台任务结束", "Waiting for foreground tasks"),
      failed: t("整理失败，将自动重试", "Failed · will retry"), paused: t("已暂停", "Paused"),
      done: t("已整理", "Completed"), waiting: t("等待会话空闲", "Waiting for idle time"),
    };
    const rank = (p: Project) => ({ review: 0, model: 1, failed: 1, running: 2, busy: 3, waiting: 3, done: 4, paused: 5 })[p.state];
    const rows = [...projects].sort((a, b) => rank(a) - rank(b) || (b.lastSuccess ?? 0) - (a.lastSuccess ?? 0));
    const date = (ms: number) => new Date(ms).toLocaleString(locale, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
    if (scopeId !== "personal") return <button type="button" className={styles.returnLink} onClick={() => openScope("personal")}>
      <Icon name="back" />{t("全部项目", "All projects")}</button>;
    const enabled = status.enabled !== false;
    return <section className={styles.activity} aria-label={t("记忆整理", "Memory reflection")}>
      <header className={styles.activityHeader}>
        <div><h2>{t("项目记忆", "Project memories")}</h2>
          <span className={styles.meta}>{status.modelLabel}</span></div>
        <span role="status" className={styles.indicator} data-enabled={enabled && !error && !status.failed}>
          {error || status.failed ? t("状态异常", "Needs attention") : enabled ? t("自动生成已开启", "Automatic generation on") : t("自动生成已关闭", "Automatic generation off")}
        </span>
      </header>
      {error && <p role="alert">{t("无法刷新，以下为上次读取的状态。", "Could not refresh. Showing the last known status.")}</p>}
      {rows.length ? <ul className={styles.projects}>{rows.map(row => <li key={row.id}>
        <button type="button" onClick={() => row.state === "review" ? openReview(row.id) : openScope(row.id)}>
          <Icon name="folder" />
          <span className={styles.projectName} title={row.path}><strong>{folderName(row.path)}</strong>
            <small>{row.path}</small></span>
          <span className={styles.projectState} data-state={row.state}>
            <strong>{labels[row.state]}</strong>
            <small>{t(`${row.entries} 条记忆`, `${row.entries} saved`)}
              {row.lastSuccess && " · " + t("上次整理 ", "Last run ") + date(row.lastSuccess)}
              {row.nextCheck && <span className={styles.nextCheck}>{t("下次检查 ", "Next check ")}{date(row.nextCheck)}</span>}</small>
          </span>
          <Icon name="chevron" />
        </button>
      </li>)}</ul> : <div className={styles.zero}>
        <Icon name="chat" /><div><strong>{enabled ? t("等待新的 Coding 会话", "Waiting for a new Coding session") : t("自动生成已暂停", "Generation paused")}</strong>
        <p>{enabled ? t("会话空闲约 1 分钟后开始整理。每个项目单独保存，无需选择文件夹。", "After about a minute of inactivity, Dreaming organizes each project separately. No folder selection needed.")
          : t("在 Coding 设置中打开「自动生成记忆」即可继续。", "Turn on automatic generation in Coding settings to resume.")}</p></div></div>}
    </section>;
  }
  const active = status?.state !== "unconfigured" && status?.state !== "paused" && !!status?.workspace;
  const target = workspace || status?.workspace || "";
  const label = status && ({
    unconfigured: t("尚未开始", "Not set up"), paused: t("已暂停", "Paused"),
    waiting: t("等待新的对话", "Waiting for new conversations"), scheduled: t("已安排整理", "Reflection scheduled"),
    running: t("正在整理", "Reflecting"), review: t("有候选待审核", "Ready for review"), error: t("需要处理", "Needs attention"),
  })[status.state];
  const reason = status?.reason && ({
    unavailable: t("当前环境未启用 Coding 与 Dreaming 的本机接入。", "Coding and Dreaming need to be enabled in a supported local environment."),
    workspace_unavailable: t("找不到已授权的工作区，请重新选择。", "The authorized workspace is unavailable. Choose a workspace again."),
    failed: t("上次整理失败。", "The last reflection failed."),
    backoff: t("上次整理失败，稍后会自动重试。", "The last reflection failed. Dreaming will retry automatically."),
    reflection_timeout: t("上次整理超时。", "The last reflection timed out."),
    actor_failed: t("上次整理任务异常退出。", "The last reflection task stopped unexpectedly."),
    no_increment: t("有新的会话内容后会自动检查。", "Dreaming will check again after there’s new conversation activity."),
    no_sources: t("在这个工作区新建一个 Coding 会话，之后会自动整理。", "Start a new Coding session in this workspace to contribute conversations."),
    model_unavailable: t("没有可用的整理模型。", "No reflection model is available."),
    egress_not_approved: t("需要批准选定模型接收会话内容。", "Approve sending conversation excerpts to the selected model."),
    foreground_busy: t("等前台任务结束后再整理。", "Reflection waits until foreground tasks finish."),
  } as Record<string, string>)[status.reason];
  const formatDate = (ms: number) => new Date(ms).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" });
  return <section className={styles.onboarding} aria-label={t("记忆整理", "Memory reflection")}>
    <div className={styles.onboardingRow}>
      <div className={styles.onboardingText}>
        <h2>{t("自动整理记忆", "Automatic memory reflection")}</h2>
        {status?.workspace ? <p title={status.workspace}>{folderName(status.workspace)} · {label}</p> :
          <p>{t("在 Coding 设置中开启「自动生成记忆」，即可按项目整理新会话。也可以只授权一个工作区。", "Turn on automatic generation in Coding settings for all projects, or authorize a single workspace here.")}</p>}
      </div>
      {status?.state === "unconfigured" && !preview && !error && openSettings && <Button onClick={openSettings}>{t("打开插件设置", "Open plugin settings")}</Button>}
      {chooseDirectory && <Button disabled={busy} onClick={() => void choose()}>
        {target ? t("更换工作区", "Change workspace") : t("选择工作区", "Choose workspace")}
      </Button>}
    </div>
    {status && !active && !!status.availableWorkspaces?.length && <label className={styles.onboardingRow}>
      {t("已打开的工作区", "Recent workspaces")}
      <Select value={status.availableWorkspaces.includes(target) ? target : ""} disabled={busy} onChange={event => void select(event.currentTarget.value)}>
        <option value="">{t("选择工作区", "Choose a workspace")}</option>
        {status.availableWorkspaces.map(path => <option key={path} value={path}>{path}</option>)}
      </Select>
    </label>}
    {status?.state === "paused" && target && !preview && <Button disabled={busy} onClick={() => void select(target)}>
      {t("继续整理", "Resume reflection")}
    </Button>}
    {status && preview && <div className={styles.onboardingConsent}>
      <strong>{preview.workspace}</strong>
      <p>{t("授权后，此工作区新建的 Coding 会话可以读取该工作区已发布的记忆，并贡献对话供整理。不会开启个人记忆权限。", "New Coding sessions in this workspace can read its published memories and contribute conversations for reflection. This does not grant personal memory access.")}</p>
      <p>{preview.local
        ? t("对话片段会交给本机模型处理：", "Conversation excerpts are processed by a local model: ")
        : t("整理时会把对话片段发送给远程模型：", "Reflection sends conversation excerpts to a remote model: ")}
        <strong>{preview.modelLabel}</strong> · <span>{preview.endpoint}</span>
      </p>
      {preview.replacesWorkspace && <p>{t("继续将停止整理之前的工作区：", "Continuing stops reflection for the previous workspace: ")}{preview.replacesWorkspace}</p>}
      <label className={styles.onboardingOption}><input type="checkbox" checked={publish} disabled={busy} onChange={event => setPublish(event.currentTarget.checked)} />
        {t("自动保存明确的新技术约定；更新、冲突和不确定内容仍需审核。", "Automatically save clear new technical conventions. Updates, conflicts, and uncertain entries still require review.")}</label>
      <div className={styles.onboardingActions}>
        <Button disabled={busy} onClick={() => void change("start", preview.workspace)}>{t("授权并开始", "Authorize and start")}</Button>
        <Button disabled={busy} onClick={() => { setPreview(undefined); setWorkspace(""); setPublish(false); }}>
          {t("取消", "Cancel")}
        </Button>
      </div>
    </div>}
    {status && (active || reason) && <div className={styles.onboardingFacts}>
      {typeof status.lastSuccess === "number" && Number.isFinite(status.lastSuccess) && <span>{t("上次整理", "Last successful reflection")} {formatDate(status.lastSuccess)}</span>}
      {typeof status.nextCheck === "number" && Number.isFinite(status.nextCheck) && <span>{t("下次检查", "Next check")} {formatDate(status.nextCheck)}</span>}
      {reason && <span>{reason}</span>}
      {status.modelLabel && <span>{t("整理模型", "Reflection model")} · {status.modelLabel}</span>}
    </div>}
    {status?.workspace && <div className={styles.onboardingActions}>
      {status.state === "review" && status.scopeId && <Button disabled={busy} onClick={() => openReview(status.scopeId!)}>{t("查看候选", "Review candidate")}</Button>}
      {status.reason === "egress_not_approved" && !preview && <Button disabled={busy} onClick={() => void select(status.workspace!)}>
        {t("确认模型", "Confirm model")}
      </Button>}
      {active && <Button disabled={busy} onClick={() => void change("pause", status.workspace!)}>{t("暂停", "Pause")}</Button>}
      {confirmRevoke ? <>
        <span>{t("停止贡献会话并移除在此授予的工作区读取权限，不删除已发布记忆。", "Stop contributing conversations and remove workspace read access granted here. Published memories are kept.")}</span>
        <Button disabled={busy} onClick={() => void change("revoke", status.workspace!)}>{t("确认撤销", "Confirm revoke")}</Button>
        <Button disabled={busy} onClick={() => setConfirmRevoke(false)}>{t("取消", "Cancel")}</Button>
      </> : <Button disabled={busy} onClick={() => setConfirmRevoke(true)}>{t("撤销授权", "Revoke access")}</Button>}
    </div>}
    {status?.reason === "model_unavailable" && openSettings && <Button onClick={openSettings}>{t("打开模型设置", "Open model settings")}</Button>}
    {error && <div className={styles.onboardingActions} role="alert"><span>{error === "preview" ? t("无法确认整理模型或工作区，尚未授权。", "Could not verify the model or workspace. No access was granted.") : error === "load"
      ? t("暂时无法读取自动整理状态。", "Could not load the reflection status.")
      : t("未能完成操作。请确认工作区可用后重试。", "Could not complete the action. Check the workspace and try again.")}</span>
      {error === "preview" && openSettings && <Button onClick={openSettings}>{t("打开插件设置", "Open plugin settings")}</Button>}
      {error === "load" && <Button onClick={() => setRevision(n => n + 1)}>{t("重试", "Retry")}</Button>}</div>}
  </section>;
}
