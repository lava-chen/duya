import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import styles from "./published-files.module.css";
import { ModelPicker, activateCatalogModel, catalogModelOptions } from "@duya/ui";
import type { AgentUiPlugin, HostContext, HostModels, HostPluginSettingsSnapshot } from "@duya/ui";
import { Button, Icon, Input, ListItemLabel, ListRow, ListSectionHeader, Select, Switch } from "@duya/ui/primitives";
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
  const [status, setStatus] = useState<{ enabled?: boolean; projectMode?: boolean; registered?: boolean; automaticSupported?: boolean; error?: string;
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
      {status?.projectMode ? <SettingsRow title={t("已开启自动生成记忆", "Automatic memory generation enabled")}
        description={t("按项目独立整理。可在 Coding 设置中管理模型和开关。", "Projects are organized separately. Manage the model and switches in Coding settings.")} />
        : !settings || !config ? <SettingsRow title={t("连接本机 Host 后可配置", "Connect to the local Host to configure")} />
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
  const [editor, setEditor] = useState<"new" | "edit">();
  const [notice, setNotice] = useState("");
  const [loadingNotes, setLoadingNotes] = useState(false);
  const [notes, setNotes] = useState<Note[]>([]);
  const [review, setReview] = useState<ReviewState>();
  const [reviewFailed, setReviewFailed] = useState(false);
  const [history, setHistory] = useState<{ finished: number; outcome: string; failure: string | null }[]>([]);
  const [sources, setSources] = useState<{ actor: string; harness: string }[]>([]);
  const [exclude, setExclude] = useState<string>();
  const [source, setSource] = useState<{ scopeId: string; candidateId: string; text: string }>();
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
          selectScope("personal");
        }
      }
    }, fail);
    if (tab === "notes") {
      setLoadingNotes(true);
      void port("list", { scopeId }).then(result => {
        if (live && Array.isArray(result)) setNotes(result as Note[]);
      }, fail).finally(() => { if (live) setLoadingNotes(false); });
    }
    if (tab !== "review") return () => { live = false; };
    function loadReview() {
      void port!("review", { scopeId }).then(value => { if (live) { setReview(value as ReviewState ?? undefined); setReviewFailed(false); } },
        () => { if (live) { setReview(undefined); setReviewFailed(true); } });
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
      setSource({ scopeId, candidateId,
        text: typeof text === "string" ? text : t("来源暂不可读。", "Source unavailable.") });
    } catch (cause) { setError(cause instanceof Error ? cause.message : t("无法读取来源。", "Could not read source.")); }
  }
  async function run(op: string, payload: object) {
    if (!port || busy) return;
    setBusy(true); setError(""); setNotice("");
    try {
      await port(op, { ...payload, scopeId });
      setRevision(previous => previous + 1); setPending(undefined); setExclude(undefined);
      setNotice(({ "set-rule": t("规则已保存", "Rule saved"), "revoke-entry": t("记忆已撤销", "Memory revoked"),
        approve: t("审核完成，已发布可用的变更", "Review complete. Eligible changes published."),
        reject: t("已拒绝本次建议", "Suggestion rejected"), "exclude-source": t("已排除此会话", "Session excluded") } as Record<string, string>)[op] ?? "");
      if (op === "set-rule") { setKey(""); setValue(""); setEditor(undefined); setQuery(""); }
      if (op === "approve" || op === "reject") { setSource(undefined); setReview(undefined); }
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
  const selectView = (id: typeof tab) => {
    setOpenPath(undefined); setTab(id); setNotice(""); setPending(undefined); setExclude(undefined); setSource(undefined);
  };
  const selectScope = (id: string, view: typeof tab = "overview") => {
    setNotes([]); setKey(""); setValue(""); setError(""); setQuery(""); setEditor(undefined);
    setReview(undefined); setReviewFailed(false); setSources([]); setHistory([]); selectView(view); setScopeId(id);
  };
  const scopeName = scopes.find(scope => scope.id === scopeId)?.path;
  const scopePicker = <Select aria-label={scopeLabel} value={scopeId}
    disabled={busy} onChange={event => selectScope(event.currentTarget.value, tab === "review" ? "overview" : tab)}>
    <option value="personal">{t("个人记忆", "Personal memory")}</option>
    {scopes.filter(scope => scope.path).map(scope => <option key={scope.id} value={scope.id}>{scope.path}</option>)}
  </Select>;
  const sidebar = host.sidebar && createPortal(<div className={styles.sidebarControls}>
    <ListSectionHeader>{scopeLabel}</ListSectionHeader>
    <div className={styles.scopePicker}>{scopePicker}</div>
    <nav aria-label={viewLabel}>
      {views.map(({ id, label, icon }) => <ListRow selected={tab === id} key={id}>
        <button type="button" disabled={busy} className={styles.railButton} aria-current={tab === id ? "page" : undefined} onClick={() => selectView(id)}>
          <ListItemLabel icon={icon}>{label}</ListItemLabel>
        </button>
      </ListRow>)}
    </nav>
  </div>, host.sidebar.mount);
  const filtered = notes.filter(note => (note.key + " " + note.value).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const outcomes: Record<string, string> = {
    candidate: t("生成建议", "Suggestion generated"), empty: t("无需更新", "No changes needed"),
    failed: t("整理失败", "Reflection failed"), cancelled: t("已取消", "Cancelled"), rejected: t("已拒绝", "Rejected"),
  };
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
            scopeName={scopeName} openScope={selectScope} openNotes={() => selectView("notes")}
            revision={revision} locale={host.locale} openFile={openFile} openReview={() => selectView("review")}
            chooseDirectory={host.bridge?.chooseDirectory}
            onOnboardingChanged={() => setRevision(previous => previous + 1)}
            openOnboardingReview={id => selectScope(id, "review")}
            openSettings={host.openPluginCenter ? () => host.openPluginCenter?.("plugins") : undefined} /> : undefined} />}
        {notice && <p role="status" className={styles.notice}>{notice}</p>}
        {tab === "notes" && <section className={styles.library}>
          <header className={styles.overviewHeader}>
            <div><h1>{t("已发布记忆", "Published memory")}</h1>
              <p>{scopeName ?? t("个人记忆", "Personal memory")}</p></div>
            {!editor && <Button className={styles.addRule} disabled={busy} onClick={() => {
              setKey(""); setValue(""); setEditor("new"); setNotice(""); setPending(undefined);
            }}><Icon name="plus" />{t("添加规则", "Add rule")}</Button>}
          </header>
          {editor && <form className={styles.editor} onSubmit={event => {
            event.preventDefault();
            if (value.trim()) void run("set-rule", { key: key || "rule." + crypto.randomUUID(), value: value.trim() });
          }}>
            <label>{editor === "new" ? t("新规则", "New rule") : t("编辑规则", "Edit rule")}
              <textarea autoFocus rows={3} required disabled={busy} value={value} onChange={e => setValue(e.currentTarget.value)}
                placeholder={t("例如，提交前先运行单元测试。", "For example, run unit tests before committing.")} />
            </label>
            <div className={styles.actions}>
              <Button type="button" disabled={busy} onClick={() => { setEditor(undefined); setError(""); }}>{t("取消", "Cancel")}</Button>
              <Button tone="primary" type="submit" disabled={busy || !value.trim()}>{t("保存", "Save")}</Button>
            </div>
          </form>}
          <div className={styles.search}>
            <Icon name="search" />
            <Input aria-label={t("搜索记忆", "Search memory")} placeholder={t("搜索记忆", "Search memory")}
              value={query} onChange={e => { setQuery(e.currentTarget.value); setPending(undefined); }} />
            {query && <Button onClick={() => setQuery("")}>{t("清除", "Clear")}</Button>}
          </div>
          {loadingNotes ? <p role="status">{t("正在读取…", "Loading…")}</p> : !filtered.length ? <div className={styles.zero}>
            <Icon name={query ? "search" : "archive"} /><div><strong>{query ? t("未找到匹配的记忆", "No matching memories") : t("还没有已保存的记忆", "No saved memories yet")}</strong>
            <p>{query ? t("试试更短的关键词。", "Try a shorter search.") : scopeId === "personal"
              ? t("添加一条希望 Coding 在不同项目中都遵守的规则。", "Add a rule for Coding to follow across projects.")
              : t("已发布的项目约定和手动添加的规则会显示在这里。", "Published conventions and your rules will appear here.")}</p></div>
          </div> : <ul className={styles.notes}>{filtered.map(note =>
            <li key={note.entry_id}>
              <div className={styles.noteBody}>
                <small>{note.author_kind === "user" ? t("我的规则", "My rule") : "Dreaming"}
                  {!/^rule\.[a-f0-9-]{36}$/.test(note.key) && " · " + note.key}</small>
                <p>{note.value}</p>
                {!!note.evidence_refs?.length && <details><summary>{t("来源", "Sources")} · {note.evidence_refs.length}</summary>
                  {note.evidence_refs.map(ref => <blockquote key={ref.session_id + ref.entry_id}>{ref.quote}
                    <small>{ref.session_id} / {ref.entry_id}</small></blockquote>)}</details>}
                {pending === note.entry_id && <p role="alert">{t("撤销后，新会话将无法读取这条记忆。此操作无法撤回。", "Future sessions will lose access to this memory. This cannot be undone.")}</p>}
              </div>
              <div className={styles.actions}>
                {pending === note.entry_id ? <>
                  <Button disabled={busy} onClick={() => setPending(undefined)}>{t("取消", "Cancel")}</Button>
                  <Button disabled={busy} onClick={() => void run("revoke-entry", { entryId: note.entry_id })}>{t("确认撤销", "Confirm revoke")}</Button>
                </> : <>
                  {note.author_kind === "user" && <Button disabled={busy || !!editor} onClick={() => {
                    setKey(note.key); setValue(note.value); setEditor("edit"); setNotice(""); setPending(undefined);
                  }}>{t("编辑", "Edit")}</Button>}
                  <Button disabled={busy || !!editor} onClick={() => setPending(note.entry_id)}>{t("撤销", "Revoke")}</Button>
                </>}
              </div>
            </li>)}</ul>}
        </section>}
        {error && <p role="alert">{error}</p>}
      </>}
    {tab === "review" && port && scopeId !== "personal" && <SettingsSection title={t("整理与审核", "Reflection and review")}>
      <button type="button" className={styles.returnLink} onClick={() => selectScope("personal")}><Icon name="back" />{t("全部项目", "All projects")}</button>
      <p className={styles.meta}>{scopeName}</p>
      <SettingsGroup>
        <SettingsRow title={review?.status.running ? t("正在整理", "Reflecting") : t("整理状态", "Reflection status")}
          description={<>{reviewFailed ? t("读取失败，正在重试…", "Could not load review. Retrying…") : !review ? t("正在读取…", "Loading…") : review.status.pending_candidate_id
            ? t("有新建议待审核", "New suggestion ready for review") : review.status.running ? t("正在分析会话", "Analyzing sessions")
            : t("暂无待审核的内容", "Nothing to review")}{review?.status.last_success_ms ? <><br />{
            new Date(review.status.last_success_ms).toLocaleString(host.locale)}</> : null}
            {review?.status.last_outcome?.failure && <><br />{failureText(review.status.last_outcome.failure)}</>}</>} />
        {review?.unavailable && <SettingsRow title={t("来源授权已变化，此候选不可发布。", "Source permission changed. This candidate cannot be published.")} />}
        {review?.candidate?.changes.map(change => <SettingsRow key={change.entry.entry_id}
          title={<>{change.type === "supersede" ? t("更新", "Update") : change.type === "conflict_needs_review"
            ? t("冲突", "Conflict") : t("新增", "Add")} · {change.entry.key}</>} description={<>{change.previous && <div>{change.type === "supersede" ? <del>{change.previous.value}</del> : change.previous.value}</div>}
            <div>{change.entry.value}</div>{change.type === "conflict_needs_review" &&
              <div>{change.reason === "possible_duplicate"
                ? <>{t("可能重复，审核不会删除或覆盖原记忆。", "Possible duplicate. Review will not remove or overwrite either memory.")}
                  {change.entry.reflection?.related_keys.map(key => <div key={key}><code>{key}</code></div>)}</>
                : t("有冲突，批准时不会覆盖原记忆。", "Conflict: approval will not overwrite the existing memory.")}</div>}
            {change.entry.evidence_refs?.map((ref, index) => <div key={ref.session_id + "/" + ref.entry_id}>
              <Button onClick={() => void showSource(ref, review.candidate!.candidate_id)}>
                {t("查看来源", "View source")} · {index + 1}</Button></div>)}</>} />)}
        {source?.scopeId === scopeId && source?.candidateId === review?.candidate?.candidate_id &&
          <SettingsRow title={t("原始对话片段", "Conversation excerpt")} description={<span style={{ whiteSpace: "pre-wrap" }}>{source.text}</span>}
            control={<Button onClick={() => setSource(undefined)}>{t("关闭来源", "Close source")}</Button>} />}
        {!!review?.status.pending_candidate_id && <SettingsRow title={t("审核候选", "Review candidate")}
          control={<div style={{ display: "flex", gap: 6 }}>
            <Button tone="primary" disabled={busy || !review.candidate} onClick={() => {
              if (!review.candidate) return;
              const { changes: _changes, ...approval } = review.candidate;
              void run("approve", approval);
            }}>{t("批准并发布", "Approve and publish")}</Button>
            <Button disabled={busy} onClick={() => void run("reject", { candidate_id: review.status.pending_candidate_id })}>
              {t("拒绝", "Reject")}</Button>
          </div>} />}
      </SettingsGroup>
      {!!history.length && <details className={styles.disclosure}><summary>{t("整理历史", "Reflection history")} · {history.length}</summary><SettingsGroup>{history.map((row, index) => <SettingsRow key={row.finished + ":" + index}
        title={new Date(row.finished).toLocaleString(host.locale)} description={row.failure ? failureText(row.failure) : undefined}
        control={<span className="duya-settings-value">{outcomes[row.outcome] ?? t("已结束", "Finished")}</span>} />)}</SettingsGroup></details>}
      {!!sources.length && <details className={styles.disclosure}><summary>{t("会话来源", "Source sessions")} · {sources.length}</summary><SettingsGroup>{sources.map(source => <SettingsRow key={source.actor} title={source.harness}
        description={source.actor} control={exclude === source.actor
          ? <div style={{ display: "flex", gap: 6 }}><Button disabled={busy} onClick={() => void run("exclude-source", { actor: source.actor })}>
            {t("确认排除", "Confirm exclusion")}</Button><Button onClick={() => setExclude(undefined)}>{t("取消", "Cancel")}</Button></div>
          : <Button disabled={busy} onClick={() => setExclude(source.actor)}>{t("排除会话", "Exclude session")}</Button>} />)}</SettingsGroup></details>}
    </SettingsSection>}
  </main>;
}
export default { id: manifest.id, name: manifest.name, SettingsView: DreamingSettings, View: MemoryWorkbench } satisfies AgentUiPlugin;
