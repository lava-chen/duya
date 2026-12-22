import React, { useEffect, useState } from "react";
import type { PluginManifest } from "@duya/plugin";
import type { HostPluginSettingsPort, HostPluginSettingsSnapshot } from "@duya/ui";
import { Button, Select, Switch } from "@duya/ui/primitives";
import { SettingsGroup, SettingsRow, SettingsSection } from "@duya/ui/settings";

const READ = "duya.memory.read/v1";
const PROPOSE = "duya.memory.propose/v1";

type Route = { profile: string; model: string; provider: string; endpoint: string; local: boolean; approval: string };
function isRoute(value: unknown): value is Route {
  const row = value as Partial<Route> | null;
  return !!row && typeof row.local === "boolean" &&
    [row.profile, row.model, row.provider, row.endpoint, row.approval].every(v => typeof v === "string" && !!v);
}

type Preference = { providerId: string; enabled: boolean; readPersonal: boolean; readWorkspace: boolean;
  readProjects?: boolean; projectAutomation?: { id: string; profile: string; approval: string } | null;
  contribute: boolean; propose: boolean; workspace: string };
const defaults: Preference = { providerId: "", enabled: false, readPersonal: false, readWorkspace: false,
  contribute: false, propose: false, workspace: "" };

function parse(value: unknown): Preference {
  const v = value && typeof value === "object" ? value as Partial<Preference> : {};
  const grant = v.projectAutomation;
  return { ...(v.readProjects === true && { readProjects: true }),
    ...(grant && typeof grant.id === "string" && typeof grant.profile === "string" && typeof grant.approval === "string"
      && { projectAutomation: grant }),
    providerId: typeof v.providerId === "string" ? v.providerId : "", enabled: v.enabled === true,
    readPersonal: v.readPersonal === true, readWorkspace: v.readWorkspace === true, contribute: v.contribute === true,
    propose: v.propose === true, workspace: typeof v.workspace === "string" ? v.workspace : "" };
}

export function HarnessMemorySettings(props: { manifest: PluginManifest; providers: readonly PluginManifest[];
  openProvider?: (id: string) => void; settings: HostPluginSettingsPort; locale: string; service?: (operation: string) => Promise<unknown>; chooseDirectory?: () => Promise<string | null> }) {
  const uses = props.manifest.contracts?.consumes?.map(slot => slot.capability) ?? [];
  if (!props.manifest.agent || !uses.some(id => id === READ || id === PROPOSE)) return null;
  return <MemorySettings {...props} supportsRead={uses.includes(READ)} supportsProposal={uses.includes(PROPOSE)} />;
}

function MemorySettings({ providers, openProvider, settings, locale, service, chooseDirectory, supportsRead, supportsProposal }: Parameters<typeof HarnessMemorySettings>[0] &
  { supportsRead: boolean; supportsProposal: boolean }) {
  const t = (zh: string, en: string) => locale.toLowerCase().startsWith("zh") ? zh : en;
  const [snapshot, setSnapshot] = useState<HostPluginSettingsSnapshot>();
  const [draft, setDraft] = useState<Preference>(defaults);
  const [error, setError] = useState("");
  const [choosing, setChoosing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [projectProvider, setProjectProvider] = useState("");
  const [routes, setRoutes] = useState<Route[]>();
  const [choice, setChoice] = useState("");
  const [acceptsEvidence, setAcceptsEvidence] = useState(false);
  useEffect(() => {
    let live = true;
    setAcceptsEvidence(false); setProjectProvider("");
    void service?.("status").then(status => {
      const info = status as { sessionEvidence?: boolean; projectProvider?: string } | null;
      if (live && info?.sessionEvidence === true) {
        setAcceptsEvidence(true);
        if (typeof info.projectProvider === "string") setProjectProvider(info.projectProvider);
      }
    }, () => {});
    return () => { live = false; };
  }, [service]);
  useEffect(() => {
    let live = true;
    void settings.load().then(value => {
      if (live) { setSnapshot(value); setDraft(parse(value.value.memory)); setError(""); }
    }, () => { if (live) setError(t("无法读取已保存的授权。", "Could not read saved permissions.")); });
    return () => { live = false; };
  }, [settings, reload, locale]);
  const eligible = providers.filter(provider => provider.contracts?.provides?.some(offer =>
    offer.kind === "resource" && offer.trustTier === "kernel-provider" &&
    ((supportsRead && offer.id === READ) || (supportsProposal && offer.id === PROPOSE))));
  const selected = eligible.find(provider => provider.id === draft.providerId);
  const selectionSupportsRead = selected?.contracts?.provides?.some(offer => offer.id === READ);
  const single = eligible.length === 1 ? eligible[0] : undefined;
  const canStartPersonal = !draft.providerId && !!single && supportsRead &&
    !!single.contracts?.provides?.some(offer => offer.id === READ);
  const hasWorkspaceAccess = draft.readWorkspace || draft.contribute || draft.propose;
  const simple = !!projectProvider && single?.id === projectProvider && (!draft.providerId || !!selected) &&
    !hasWorkspaceAccess && supportsRead;
  useEffect(() => {
    if (!simple || !service || !draft.enabled) return;
    let live = true;
    setRoutes(undefined);
    void service("memory-options").then(value => {
      if (live) setRoutes(Array.isArray(value) ? value.filter(isRoute) : []);
    }, () => { if (live) setRoutes([]); });
    return () => { live = false; };
  }, [simple, service, draft.enabled, reload]);
  const [progress, setProgress] = useState("");
  useEffect(() => {
    if (!simple || !service || !draft.enabled || !draft.projectAutomation) return;
    let live = true;
    const refresh = () => void service("memory-progress").then(value => {
      if (live && typeof value === "string") setProgress(value);
    }, () => { if (live) setProgress("error"); });
    refresh();
    const timer = setInterval(refresh, 10000);
    return () => { live = false; clearInterval(timer); };
  }, [simple, service, draft.enabled, draft.projectAutomation]);
  const [expanded, setExpanded] = useState(false);
  const locked = busy || choosing;
  const canEnable = (!!selected || canStartPersonal || (!draft.providerId && !!single)) &&
    (!hasWorkspaceAccess || !!draft.workspace);
  async function edit(patch: Partial<Preference>) {
    if (!snapshot || busy) return;
    const preference = { ...draft, ...patch };
    setDraft(preference);
    setError("");
    setBusy(true);
    try {
      const next = await settings.save(snapshot.revision, { ...snapshot.value, memory: preference });
      setSnapshot(next);
      setDraft(parse(next.value.memory));
    } catch {
      setDraft(parse(snapshot.value.memory));
      setError(t("未能保存更改，已恢复上一次的设置。", "Could not save. Previous settings were restored."));
    } finally { setBusy(false); }
  }
  async function selectWorkspace() {
    if (!chooseDirectory || locked) return;
    setChoosing(true);
    try {
      const workspace = await chooseDirectory();
      if (workspace && workspace !== draft.workspace) {
        await edit({ workspace, readWorkspace: false, contribute: false, propose: false });
      }
    } catch {
      setError(t("无法选择工作区。", "Could not select workspace."));
    } finally { setChoosing(false); }
  }
  const toggle = (key: "readPersonal" | "readWorkspace" | "contribute" | "propose", label: string, disabled = false, description?: string) =>
    <SettingsRow title={label} description={description} control={<Switch aria-label={label} checked={draft[key]} disabled={locked || disabled}
      onChange={event => { void edit({ [key]: event.currentTarget.checked }); }} />} />;
  if (simple && snapshot) {
    const grant = draft.projectAutomation;
    const route = grant ? routes?.find(item => item.profile === grant.profile && item.approval === grant.approval)
      : routes?.find(item => item.profile === choice) ?? routes?.[0];
    const progressLabel = grant && route && ({
      new: t("等待新会话", "Waiting for a new session"),
      waiting: t("等待会话空闲或有新内容", "Waiting for idle time or new content"),
      running: t("正在整理", "Reflecting"),
      review: t("有记忆待审核", "Memories ready for review"),
      completed: t("已完成整理", "Reflection completed"),
      error: t("整理遇到问题，请在 Dreaming 查看", "Reflection needs attention in Dreaming"),
    } as Record<string, string>)[progress];
    const useLabel = t("使用长期记忆", "Use long-term memory");
    const generateLabel = t("自动生成记忆", "Generate memories automatically");
    return <SettingsSection title={t("长期记忆", "Memory")}>
      <SettingsGroup>
        <SettingsRow title={useLabel} description={t("新会话可使用个人记忆和当前项目已保存的记忆。", "New sessions can use personal memories and memories saved for this project.")}
          control={<Switch aria-label={useLabel} checked={draft.enabled} disabled={locked}
            onChange={event => void edit({ enabled: event.currentTarget.checked, providerId: projectProvider,
              readPersonal: true, readProjects: true, projectAutomation: null })} />} />
        <SettingsRow title={generateLabel} description={<>
          {t("所有项目的新会话空闲约 1 分钟后分别整理。自动保存部分技术约定，其余在 Dreaming 审核。",
            "Organize new sessions across all projects separately after about one idle minute. Save select conventions and review other changes in Dreaming.")}
          {draft.enabled && <div>{route ? <>
            {route.local ? t("本机处理", "Processed locally") : t("对话片段将发送到", "Conversation excerpts will be sent to")} {route.model} · {route.endpoint}
          </> : !routes ? t("正在检查模型…", "Checking models…") : grant
            ? t("模型已变更或不可用，已暂停。关闭后重新开启以确认模型。", "Paused. The model changed or is unavailable. Turn off and re-enable to confirm.")
            : t("请先在模型设置中连接可用模型。", "Connect an available model in Settings first.")}</div>}
        </>} control={<Switch aria-label={generateLabel} checked={draft.enabled && !!grant}
          disabled={locked || !draft.enabled || (!grant && !route)}
          onChange={event => void edit({ readProjects: true, projectAutomation: event.currentTarget.checked && route
            ? { id: crypto.randomUUID(), profile: route.profile, approval: route.approval } : null })} />} />
        {draft.enabled && routes && routes.length > 1 && !grant && <SettingsRow title={t("整理模型", "Reflection model")}
          control={<Select aria-label={t("整理模型", "Reflection model")} value={route?.profile} disabled={locked}
            onChange={event => setChoice(event.currentTarget.value)}>
            {routes.map(item => <option key={item.profile} value={item.profile}>{item.model} · {item.provider} ({item.profile === "default" ? t("默认", "Default") : item.profile.startsWith("catalog-") ? item.profile.slice(-6) : item.profile})</option>)}
          </Select>} />}
        {openProvider && <SettingsRow description={progressLabel || undefined} title={t("已保存的记忆与待审核内容", "Saved memories and pending reviews")}
          control={<Button disabled={locked} onClick={() => openProvider(projectProvider)}>{t("管理", "Manage")}</Button>} />}
        {error && <SettingsRow title={<span role="alert">{error}</span>} control={<Button onClick={() => setReload(n => n + 1)}>{t("重新读取", "Reload")}</Button>} />}
      </SettingsGroup>
    </SettingsSection>;
  }
  return <SettingsSection title={t("长期记忆", "Memory")}>
    <SettingsGroup>
      {!snapshot ? <SettingsRow title={error || t("正在读取授权…", "Loading permissions…")} control={error ?
        <Button onClick={() => setReload(value => value + 1)}>{t("重试", "Retry")}</Button> : undefined} /> : <>
        <SettingsRow title={t("使用长期记忆", "Use long-term memory")}
          description={draft.enabled
            ? (selected ? t(`记忆来源：${selected.name ?? selected.id}`, `Memory source: ${selected.name ?? selected.id}`) : undefined)
            : canStartPersonal
              ? t(`开启后只读取 ${single?.name ?? single?.id} 的个人记忆，不会整理会话。`,
                `Turning this on reads personal memory from ${single?.name ?? single?.id} without contributing sessions.`)
              : draft.providerId && hasWorkspaceAccess
                ? t("重新开启会恢复上次所选的工作区权限。", "Re-enabling restores the previous workspace permissions.")
                : t("开启后可配置读取范围和会话整理。", "Enable to configure memory access and session contribution.")}
          control={<Switch aria-label={t("使用长期记忆", "Use long-term memory")} checked={draft.enabled}
            disabled={locked || (!draft.enabled && !canEnable)}
            onChange={event => {
              const enabled = event.currentTarget.checked;
              void edit(enabled && !draft.providerId && single
                ? { enabled, providerId: single.id, readPersonal: canStartPersonal } : { enabled });
            }} />} />
        {!(single && (selected || !draft.providerId)) &&
          <SettingsRow title={t("记忆来源", "Memory source")}
            description={eligible.length ? undefined : t("先在插件中心启用一个记忆插件。", "Enable a memory plug-in in Plugin Hub first.")}
            control={eligible.length ? <Select aria-label={t("记忆来源", "Memory source")} disabled={locked}
              value={draft.providerId} onChange={event => {
                const providerId = event.currentTarget.value;
                void edit({ providerId, enabled: !!providerId && draft.enabled, readPersonal: false, readWorkspace: false, contribute: false, propose: false });
              }}>
              <option value="">{t("选择记忆插件", "Choose a memory plug-in")}</option>
              {draft.providerId && !selected && <option disabled value={draft.providerId}>{draft.providerId} · {t("不可用", "Unavailable")}</option>}
              {eligible.map(provider => <option key={provider.id} value={provider.id}>{provider.name ?? provider.id}</option>)}
            </Select> : undefined} />}
        {draft.enabled && <>
          {supportsRead && selectionSupportsRead && toggle("readPersonal", t("读取个人记忆", "Read personal memory"), false,
            t("新会话可使用你已发布的个人记忆。", "New sessions can use your published personal memory."))}
          {selected && (selectionSupportsRead || acceptsEvidence || hasWorkspaceAccess) &&
            <SettingsRow title={t("工作区权限", "Workspace permissions")}
              description={hasWorkspaceAccess
                ? t("已选择工作区权限，可分别调整读取和整理。", "Workspace access is selected. Reading and contribution can be adjusted separately.")
                : t("可选。只想用个人记忆，不需要配置。", "Optional. Skip this to use personal memory only.")}
              control={<Button aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
                {expanded ? t("收起", "Hide") : t("配置", "Configure")}</Button>} />}
          {expanded && selected && <>
            <SettingsRow title={t("授权工作区", "Authorized workspace")}
              description={draft.workspace || t("先选择文件夹，再开启下方权限。", "Choose a folder before granting access.")}
              control={<Button disabled={!chooseDirectory || locked} onClick={() => { void selectWorkspace(); }}>
                {draft.workspace ? t("更换文件夹", "Change folder") : t("选择文件夹", "Choose folder")}</Button>} />
            {supportsRead && selectionSupportsRead && toggle("readWorkspace", t("读取工作区记忆", "Read workspace memory"),
              !draft.workspace && !draft.readWorkspace)}
            {(acceptsEvidence || draft.contribute) && toggle("contribute", t("允许整理新会话", "Allow session contribution"),
              (!acceptsEvidence || !draft.workspace) && !draft.contribute,
              t("只整理授权后在所选工作区新建的会话，不等于读取工作区记忆。",
                "Only new sessions in the selected workspace contribute. This does not grant read access."))}
            {supportsProposal && draft.propose && toggle("propose", t("提出记忆更新", "Propose memory updates"), false,
              t("当前仅可撤销现有选择。", "The existing selection can only be revoked here."))}
          </>}
        </>}
        {error && <SettingsRow title={<span role="alert">{error}</span>}
          control={<Button onClick={() => setReload(value => value + 1)}>{t("重新读取", "Reload")}</Button>} />}
      </>}
    </SettingsGroup>
  </SettingsSection>;
}
