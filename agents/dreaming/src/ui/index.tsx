import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import styles from "./published-files.module.css";
import { ModelPicker, activateCatalogModel, catalogModelOptions } from "@duya/ui";
import type { AgentUiPlugin, HostContext, HostModels, HostPluginSettingsSnapshot } from "@duya/ui";
import { Button, Input, ListItemLabel, ListRow, ListSectionHeader, Select, Switch } from "@duya/ui/primitives";
import { SettingsGroup, SettingsRow, SettingsSection } from "@duya/ui/settings";
import { TabBar } from "@duya/ui/workspace";
import { PublishedMemoryFiles } from "./published-files.js";
import { DreamingOverview } from "./overview.js";
import manifest from "../../duya-plugin.json";

type Setup = { modelProfile: string; automatic: boolean; intervalHours: number; review: "manual"; destinations: Record<string, string> };
function parse(value: unknown): Setup {
  const data = value && typeof value === "object" ? value as Partial<Setup> : {};
  return { modelProfile: typeof data.modelProfile === "string" ? data.modelProfile : "",
    automatic: data.automatic === true, intervalHours: typeof data.intervalHours === "number" ? data.intervalHours : 24,
    review: "manual", destinations: data.destinations ?? {} };
}

function DreamingSettings({ host }: { host: HostContext }) {
  const t = (zh: string, en: string) => host.locale.toLowerCase().startsWith("zh") ? zh : en;
  const [state, setState] = useState<HostPluginSettingsSnapshot>();
  const [setup, setSetup] = useState(() => parse(undefined));
  const [status, setStatus] = useState<{ enabled?: boolean; registered?: boolean; automaticSupported?: boolean; error?: string;
    jobs?: { path: string; running: boolean; decision: string | null; lastSuccess: number | null }[] }>();
  const service = host.pluginService;
  const [models, setModels] = useState<HostModels>();
  const [chosenRoute, setChosenRoute] = useState<string>();
  const [catalogError, setCatalogError] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  type Destination = { service: string; model: string; endpoint: string; local: boolean; paths: string[]; approvals: Record<string, string> };
  const [destination, setDestination] = useState<Destination>();
  const settings = host.pluginSettings;
  const config = host.config;
  useEffect(() => {
    if (!settings || !config) return;
    let open = true;
    setState(undefined); setModels(undefined); setChosenRoute(undefined); setError(""); setCatalogError(false);
    void settings.load().then(snapshot => {
      if (open) { setState(snapshot); setSetup(parse(snapshot.value.reflection)); }
    }, (cause: unknown) => {
      if (!open) return;
      const missing = cause instanceof Error && cause.message.includes("Unknown configuration operation");
      setError(missing ? t("当前连接的 Kernel 版本不支持插件设置，请在更新后重新连接。",
        "The connected Kernel does not support plug-in settings. Update it and reconnect.")
        : t("无法读取已保存的设置。", "Could not load saved settings."));
    });
    void config.models().then(available => { if (open) setModels(available); },
      () => { if (open) setCatalogError(true); });
    return () => { open = false; };
  }, [settings, config, reload, host.locale]);
  useEffect(() => {
    if (!service) return;
    let live = true;
    const poll = () => { void service("status").then(value => {
      if (live) setStatus(value as typeof status);
    }, () => { if (live) setStatus(undefined); }); };
    poll();
    const timer = setInterval(poll, 2500);
    return () => { live = false; clearInterval(timer); };
  }, [service]);
  const options = models ? catalogModelOptions(models, Boolean(config?.activateModel)) : [];
  const selected = chosenRoute ? options.find(option => option.id === chosenRoute)
    : options.find(option => option.profileIds.includes(setup.modelProfile));
  const edit = (patch: Partial<Setup>) => { setSaved(false); setDestination(undefined); setSetup(value => ({ ...value, ...patch })); };
  async function save(approved?: Destination) {
    if (!settings || !state || !config || busy || (setup.automatic && !selected) || (chosenRoute && !selected)) return;
    setBusy(true);
    try {
      let destinations = {};
      let modelProfile = setup.modelProfile;
      if (selected && chosenRoute) {
        const preferred = selected.profileIds.includes(modelProfile) ? modelProfile
          : selected.profileIds.find(id => id !== "default");
        const selection = await activateCatalogModel(config, selected, preferred);
        modelProfile = selection.id;
        if (selection.models) setModels(selection.models);
      }
      if (setup.automatic) {
        if (!service) return;
        const route = await service("preview-destinations", { profile: modelProfile }) as Destination;
        if (!route.local && Object.entries(route.approvals).some(([scope, digest]) =>
            (approved?.approvals ?? setup.destinations)[scope] !== digest)) {
          setDestination(route);
          return;
        }
        destinations = route.approvals;
      }
      const next = await settings.save(state.revision, { ...state.value, reflection: { ...state.value.reflection, ...setup, modelProfile, destinations } });
      setState(next); setSetup(parse(next.value.reflection)); setChosenRoute(undefined); setDestination(undefined); setSaved(true); setError("");
    } catch (cause) { setError(cause instanceof Error ? cause.message : t("保存失败。", "Could not save.")); }
    finally { setBusy(false); }
  }
  return <SettingsSection title={t("自动整理", "Reflection")}>
    <SettingsGroup>
      <SettingsRow title={t("服务状态", "Service status")}
        control={<span className="duya-settings-value">{!status ? t("未连接", "Not connected")
          : !status.enabled ? t("已禁用", "Disabled") : status.registered ? t("记忆读取已就绪", "Memory reads ready")
          : t("等待会话", "Waiting for a session")}</span>} description={status?.error} />
      {!settings || !config ? <SettingsRow title={t("连接本机 Host 后可配置", "Connect to the local Host to configure")} />
        : !state ? <SettingsRow title={error || t("正在读取设置…", "Loading settings…")}
          control={error && <Button onClick={() => setReload(value => value + 1)}>{t("重试", "Retry")}</Button>} /> : <>
          {catalogError && <SettingsRow title={<span role="alert">{t("模型列表读取失败，已保存的设置不受影响。",
            "Could not load models. Your saved settings were not changed.")}</span>}
            control={<Button onClick={() => setReload(value => value + 1)}>{t("重试", "Retry")}</Button>} />}
          <SettingsRow title={t("整理模型", "Reflection model")} description={!models && !catalogError
            ? t("正在读取模型列表…", "Loading models…") : undefined} control={
            <ModelPicker label={t("整理模型", "Reflection model")} disabled={busy || !models || !options.length}
              value={selected?.id ?? (setup.modelProfile ? "unavailable" : "")}
              placeholder={models && !options.length ? t("没有可用的模型", "No available models")
                : t("选择可用模型", "Choose an available model")}
              options={[
                ...(setup.modelProfile && !selected ? [{ id: "unavailable", name: t("原选模型已不可用", "Previous model unavailable"), disabled: true }] : []),
                ...options.map(option => ({ id: option.id, name: `${option.name} · ${option.accountLabel}` })),
              ]}
              onChange={id => { setChosenRoute(id); edit({}); }} />} />
          <SettingsRow title={t("自动整理", "Automatic reflection")}
            description={!status?.automaticSupported ? t("当前 Host 尚未接通后台整理。", "Automatic reflection is not available on this Host.")
              : t("会话来源在各 Harness 的「长期记忆」中授权。", "Authorize session sources in each Harness’s Memory settings.")}
            control={<Switch aria-label={t("自动整理", "Automatic reflection")} checked={setup.automatic} disabled={busy || !status?.automaticSupported || (!selected && !setup.automatic)}
              onChange={event => edit({ automatic: event.currentTarget.checked })} />} />
          <SettingsRow title={t("整理周期", "Reflection interval")}
            control={<Select aria-label={t("整理周期", "Reflection interval")} disabled={busy || !setup.automatic}
              value={setup.intervalHours} onChange={event => edit({ intervalHours: Number(event.currentTarget.value) })}>
              {[1, 6, 12, 24, 48, 168].map(hours => <option key={hours} value={hours}>{hours} {t("小时", "hours")}</option>)}
            </Select>} />
          {status?.jobs?.map(job => <SettingsRow key={job.path} title={job.path}
            description={job.lastSuccess ? new Date(job.lastSuccess).toLocaleString(host.locale) : t("尚未完成整理", "No completed reflection")}
            control={<span className="duya-settings-value">{job.running ? t("整理中", "Reflecting") : job.decision ?? "—"}</span>} />)}
          <SettingsRow title={t("审核策略", "Review policy")} control={<span className="duya-settings-value">{t("人工审核后发布", "Publish after review")}</span>} />
          <SettingsRow title={t("保存整理设置", "Save reflection settings")}
            control={<Button disabled={busy || (setup.automatic && !selected) || (Boolean(chosenRoute) && !selected)} onClick={() => void save()}>{saved ? t("已保存", "Saved") : t("保存", "Save")}</Button>} />
          {destination && <SettingsRow title={t("确认整理模型的数据去向", "Confirm reflection data destination")}
            description={<>{t("系统会向以下模型发送已获授权且经筛选的会话文本：", "Filtered, authorized conversation text will be sent to:")}
              <br />{destination.service} · {destination.model}<br />{destination.endpoint}
              {destination.paths.map(path => <div key={path}>{path}</div>)}</>}
            control={<Button disabled={busy} onClick={() => void save(destination)}>{t("确认并启用", "Confirm and enable")}</Button>} />}
          {error && <SettingsRow title={<span role="alert">{error}</span>}
            control={<Button onClick={() => setReload(value => value + 1)}>{t("重新读取", "Reload")}</Button>} />}
        </>}
    </SettingsGroup>
  </SettingsSection>;
}

type Note = { entry_id: string; key: string; value: string; author_kind: string;
  reflection?: { related_keys: string[] };
  evidence_refs?: { session_id: string; entry_id: string; quote?: string }[] };
type Review = { candidate_id: string; candidate_digest: string; base_version: number; revocation_epoch: number };
type ReviewState = { status: { running?: unknown; last_decision?: string; last_success_ms?: number; pending_candidate_id?: string;
  last_outcome?: { outcome?: string; failure?: string } }; unavailable?: boolean;
  candidate?: Review & { changes: { type: string; reason?: string; previous?: Note; entry: Note }[] } };

function MemoryWorkbench({ host }: { host: HostContext }) {
  const t = (zh: string, en: string) => host.locale.toLowerCase().startsWith("zh") ? zh : en;
  const port = host.pluginService;
  const failureText = (code: string) => ({
    model_timeout: t("模型响应超时", "The model did not respond in time"),
    driver_error: t("模型服务失败", "The model provider returned an error"),
    actor_failed: t("整理任务异常退出", "The reflection task stopped unexpectedly"),
    reflection_timeout: t("整理任务超时", "The reflection task timed out"),
    failed: t("整理失败", "Reflection failed"), cancelled: t("整理已取消", "Reflection cancelled"),
  })[code] ?? t("整理任务未完成", "Reflection did not finish");
  const [notes, setNotes] = useState<Note[]>([]);
  const [review, setReview] = useState<ReviewState>();
  const [history, setHistory] = useState<{ finished: number; outcome: string; failure: string | null }[]>([]);
  const [sources, setSources] = useState<{ actor: string; harness: string }[]>([]);
  const [exclude, setExclude] = useState<string>();
  const [source, setSource] = useState<{ scopeId: string; candidateId: string; label: string; text: string }>();
  const [scopes, setScopes] = useState<{ id: string; path?: string }[]>([]);
  const [scopeId, setScopeId] = useState("personal");
  const [tab, setTab] = useState<"overview" | "files" | "notes" | "review">("overview");
  const [openPath, setOpenPath] = useState<string>();
  const [query, setQuery] = useState("");
  const [key, setKey] = useState("");
  const [value, setValue] = useState("");
  const [pending, setPending] = useState<string>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!port) return;
    let live = true;
    const fail = () => { if (live) setError(t("无法读取记忆。", "Could not load memory.")); };
    void port("scopes").then(visible => {
      if (live && Array.isArray(visible)) {
        const available = visible as { id: string; path?: string }[];
        setScopes(available);
        if (scopeId !== "personal" && !available.some(scope => scope.id === scopeId)) {
          setScopeId("personal"); setTab("overview"); setOpenPath(undefined);
          setSource(undefined); setPending(undefined); setExclude(undefined);
        }
      }
    }, fail);
    if (tab === "notes") void port("list", { scopeId }).then(result => {
      if (live && Array.isArray(result)) setNotes(result as Note[]);
    }, fail);
    if (tab !== "review") return () => { live = false; };
    function loadReview() {
      void port!("review", { scopeId }).then(value => { if (live) setReview(value as ReviewState ?? undefined); },
        () => { if (live) setReview(undefined); });
      void port!("history", { scopeId }).then(value => { if (live && Array.isArray(value)) setHistory(value); },
        () => { if (live) setHistory([]); });
      void port!("sources", { scopeId }).then(value => { if (live && Array.isArray(value)) setSources(value); },
        () => { if (live) setSources([]); });
    }
    loadReview();
    const timer = setInterval(loadReview, 4000);
    return () => { live = false; clearInterval(timer); };
  }, [port, scopeId, revision, tab, host.locale]);
  async function showSource(ref: { session_id: string; entry_id: string }, candidateId: string) {
    if (!port) return;
    setError(""); setSource(undefined);
    try {
      const text = await port("preview-source", { scopeId, candidateId, sessionId: ref.session_id, entryId: ref.entry_id });
      setSource({ scopeId, candidateId, label: ref.session_id + " / " + ref.entry_id,
        text: typeof text === "string" ? text : t("来源暂不可读。", "Source unavailable.") });
    } catch (cause) { setError(cause instanceof Error ? cause.message : t("无法读取来源。", "Could not read source.")); }
  }
  async function run(op: string, payload: object) {
    if (!port || busy) return;
    setBusy(true); setError("");
    try {
      await port(op, { ...payload, scopeId });
      setRevision(previous => previous + 1); setPending(undefined); setExclude(undefined);
      if (op === "set-rule") { setKey(""); setValue(""); }
    } catch (cause) { setError(cause instanceof Error ? cause.message : t("操作失败。", "The operation failed.")); }
    finally { setBusy(false); }
  }
  const views = [
    { id: "overview", label: t("概览", "Overview"), icon: "hub" },
    { id: "files", label: t("生成文件", "Generated files"), icon: "files" },
    { id: "notes", label: t("记忆条目", "Memory entries"), icon: "archive" },
    ...scopeId === "personal" ? [] : [{ id: "review", label: t("审核与来源", "Review and sources"), icon: "inspector" } as const],
  ] as const;
  const scopeLabel = t("记忆范围", "Memory scope");
  const viewLabel = t("记忆视图", "Memory views");
  const openFile = (path: string) => { setOpenPath(path); setTab("files"); };
  const selectView = (id: typeof tab) => { setOpenPath(undefined); setTab(id); };
  const scopePicker = <Select aria-label={scopeLabel} value={scopeId}
    disabled={busy} onChange={event => {
      setNotes([]); setKey(""); setValue(""); setError(""); setPending(undefined); setReview(undefined); setSources([]); setSource(undefined); setHistory([]); setExclude(undefined);
      setOpenPath(undefined);
      if (tab === "review") setTab("overview");
      setScopeId(event.currentTarget.value);
    }}>
    <option value="personal">{t("个人记忆", "Personal memory")}</option>
    {scopes.filter(scope => scope.path).map(scope => <option key={scope.id} value={scope.id}>{scope.path}</option>)}
  </Select>;
  const sidebar = host.sidebar && createPortal(<div className={styles.sidebarControls}>
    <ListSectionHeader>{scopeLabel}</ListSectionHeader>
    <div className={styles.scopePicker}>{scopePicker}</div>
    <nav aria-label={viewLabel}>
      {views.map(({ id, label, icon }) => <ListRow selected={tab === id} key={id}>
        <button type="button" className={styles.railButton} aria-current={tab === id ? "page" : undefined} onClick={() => selectView(id)}>
          <ListItemLabel icon={icon}>{label}</ListItemLabel>
        </button>
      </ListRow>)}
    </nav>
  </div>, host.sidebar.mount);
  return <main aria-label={t("记忆工作台", "Memory workbench")} className={styles.workbench}>
    {!port ? <SettingsSection title={t("记忆工作台", "Memory workbench")}>
      <SettingsGroup><SettingsRow title={t("请使用可信本机 Host", "Requires the trusted local Host")} /></SettingsGroup>
    </SettingsSection> : <>
        {sidebar ?? <>
          <SettingsGroup><SettingsRow title={scopeLabel} control={scopePicker} /></SettingsGroup>
          <TabBar label={viewLabel} selected={tab} items={views}
            onSelect={id => { if (id === "overview" || id === "files" || id === "notes" || id === "review") selectView(id); }} />
        </>}
        {(tab === "files" || tab === "overview") && <PublishedMemoryFiles key={scopeId} port={port} scopeId={scopeId}
          revision={revision} sidebarMount={host.sidebar?.mount} zh={host.locale.toLowerCase().startsWith("zh")}
          initialPath={openPath} onOpenFile={openFile}
          overview={tab === "overview" ? <DreamingOverview key={scopeId} port={port} scopeId={scopeId}
            revision={revision} locale={host.locale} openFile={openFile} openReview={() => selectView("review")}
            chooseDirectory={host.bridge?.chooseDirectory}
            onOnboardingChanged={() => setRevision(previous => previous + 1)}
            openOnboardingReview={id => { setScopeId(id); selectView("review"); }}
            openSettings={host.openPluginCenter ? () => host.openPluginCenter?.("plugins") : undefined} /> : undefined} />}
        {tab === "notes" && <SettingsSection title={t("已发布记忆", "Published memory")}>
        <SettingsGroup>
          <SettingsRow title={t("搜索记忆", "Search memory")} control={<Input aria-label={t("搜索记忆", "Search memory")}
            value={query} onChange={e => setQuery(e.currentTarget.value)} />} />
          <SettingsRow title={t("记忆键", "Memory key")} control={<Input aria-label={t("记忆键", "Memory key")} value={key}
            onChange={e => setKey(e.currentTarget.value)} placeholder="workflow.preferences" />} />
          <SettingsRow title={t("记忆内容", "Memory content")} control={<Input aria-label={t("记忆内容", "Memory content")}
            value={value} onChange={e => setValue(e.currentTarget.value)} />} />
          <SettingsRow title={t("写入规则", "Write a rule")}
            control={<Button disabled={busy || !key.trim() || !value.trim()} onClick={() => void run("set-rule", { key: key.trim(), value: value.trim() })}>
              {t("保存", "Save")}</Button>} />
        </SettingsGroup>
        <SettingsGroup>{notes.filter(note => (note.key + " " + note.value).toLocaleLowerCase().includes(query.toLocaleLowerCase())).map(note =>
          <SettingsRow key={note.entry_id} title={note.key}
            description={<>{note.value}{note.evidence_refs?.map(ref =>
              <span key={ref.session_id + ref.entry_id}><br />{ref.session_id} / {ref.entry_id}{ref.quote ? ": " + ref.quote : ""}</span>)}</>}
            control={<div style={{ display: "flex", gap: 6 }}>
              {note.author_kind === "user" && <Button disabled={busy} onClick={() => { setKey(note.key); setValue(note.value); }}>{t("编辑", "Edit")}</Button>}
              {pending === note.entry_id ? <>
                <Button disabled={busy} onClick={() => void run("revoke-entry", { entryId: note.entry_id })}>{t("确认撤销", "Confirm revoke")}</Button>
                <Button onClick={() => setPending(undefined)}>{t("取消", "Cancel")}</Button>
              </> : <Button disabled={busy} onClick={() => setPending(note.entry_id)}>{t("撤销", "Revoke")}</Button>}
            </div>} />)}</SettingsGroup>
        </SettingsSection>}
        {error && <p role="alert">{error}</p>}
      </>}
    {tab === "review" && port && scopeId !== "personal" && <SettingsSection title={t("整理与审核", "Reflection and review")}>
      <SettingsGroup>
        <SettingsRow title={review?.status.running ? t("正在整理", "Reflecting") : t("整理状态", "Reflection status")}
          description={<>{review?.status.last_decision ?? "—"}{review?.status.last_success_ms ? <><br />{
            new Date(review.status.last_success_ms).toLocaleString(host.locale)}</> : null}
            {review?.status.last_outcome?.failure && <><br />{failureText(review.status.last_outcome.failure)}</>}</>} />
        {review?.unavailable && <SettingsRow title={t("来源授权已变化，此候选不可发布。", "Source permission changed. This candidate cannot be published.")} />}
        {review?.candidate?.changes.map(change => <SettingsRow key={change.entry.entry_id}
          title={change.entry.key} description={<>{change.previous && <div>{change.type === "supersede" ? <del>{change.previous.value}</del> : change.previous.value}</div>}
            <div>{change.entry.value}</div>{change.type === "conflict_needs_review" &&
              <div>{change.reason === "possible_duplicate"
                ? <>{t("可能重复，审核不会删除或覆盖原记忆。", "Possible duplicate. Review will not remove or overwrite either memory.")}
                  {change.entry.reflection?.related_keys.map(key => <div key={key}><code>{key}</code></div>)}</>
                : t("有冲突，批准时不会覆盖原记忆。", "Conflict: approval will not overwrite the existing memory.")}</div>}
            {change.entry.evidence_refs?.map(ref => <div key={ref.session_id + "/" + ref.entry_id}>
              <Button onClick={() => void showSource(ref, review.candidate!.candidate_id)}>
                {t("查看来源", "View source")} · {ref.entry_id.slice(0, 12)}</Button></div>)}</>} />)}
        {source?.scopeId === scopeId && source?.candidateId === review?.candidate?.candidate_id &&
          <SettingsRow title={source.label} description={<span style={{ whiteSpace: "pre-wrap" }}>{source.text}</span>}
            control={<Button onClick={() => setSource(undefined)}>{t("关闭来源", "Close source")}</Button>} />}
        {!!review?.status.pending_candidate_id && <SettingsRow title={t("审核候选", "Review candidate")}
          control={<div style={{ display: "flex", gap: 6 }}>
            <Button disabled={busy || !review.candidate} onClick={() => {
              if (!review.candidate) return;
              const { changes: _changes, ...approval } = review.candidate;
              void run("approve", approval);
            }}>{t("批准并发布", "Approve and publish")}</Button>
            <Button disabled={busy} onClick={() => void run("reject", { candidate_id: review.status.pending_candidate_id })}>
              {t("拒绝", "Reject")}</Button>
          </div>} />}
      </SettingsGroup>
      {!!history.length && <SettingsGroup>{history.map((row, index) => <SettingsRow key={row.finished + ":" + index}
        title={new Date(row.finished).toLocaleString(host.locale)} description={row.failure ? failureText(row.failure) : undefined}
        control={<span className="duya-settings-value">{row.outcome}</span>} />)}</SettingsGroup>}
      {!!sources.length && <SettingsGroup>{sources.map(source => <SettingsRow key={source.actor} title={source.harness}
        description={source.actor} control={exclude === source.actor
          ? <div style={{ display: "flex", gap: 6 }}><Button disabled={busy} onClick={() => void run("exclude-source", { actor: source.actor })}>
            {t("确认排除", "Confirm exclusion")}</Button><Button onClick={() => setExclude(undefined)}>{t("取消", "Cancel")}</Button></div>
          : <Button disabled={busy} onClick={() => setExclude(source.actor)}>{t("排除会话", "Exclude session")}</Button>} />)}</SettingsGroup>}
    </SettingsSection>}
  </main>;
}
export default { id: manifest.id, name: manifest.name, SettingsView: DreamingSettings, View: MemoryWorkbench } satisfies AgentUiPlugin;
