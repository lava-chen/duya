import React, { useEffect, useState } from "react";
import type { PluginManifest } from "@duya/plugin";
import type { HostPluginSettingsPort, HostPluginSettingsSnapshot } from "@duya/ui";
import { Button, Select, Switch } from "@duya/ui/primitives";
import { SettingsGroup, SettingsRow, SettingsSection } from "@duya/ui/settings";

const READ = "duya.memory.read/v1";
const PROPOSE = "duya.memory.propose/v1";

type Preference = { providerId: string; enabled: boolean; readPersonal: boolean; readWorkspace: boolean;
  contribute: boolean; propose: boolean; workspace: string };
const defaults: Preference = { providerId: "", enabled: false, readPersonal: false, readWorkspace: false,
  contribute: false, propose: false, workspace: "" };

function parse(value: unknown): Preference {
  const v = value && typeof value === "object" ? value as Partial<Preference> : {};
  return { providerId: typeof v.providerId === "string" ? v.providerId : "", enabled: v.enabled === true,
    readPersonal: v.readPersonal === true, readWorkspace: v.readWorkspace === true, contribute: v.contribute === true,
    propose: v.propose === true, workspace: typeof v.workspace === "string" ? v.workspace : "" };
}

export function HarnessMemorySettings(props: { manifest: PluginManifest; providers: readonly PluginManifest[];
  settings: HostPluginSettingsPort; locale: string; service?: (operation: string) => Promise<unknown>; chooseDirectory?: () => Promise<string | null> }) {
  const uses = props.manifest.contracts?.consumes?.map(slot => slot.capability) ?? [];
  if (!props.manifest.agent || !uses.some(id => id === READ || id === PROPOSE)) return null;
  return <MemorySettings {...props} supportsRead={uses.includes(READ)} supportsProposal={uses.includes(PROPOSE)} />;
}

function MemorySettings({ providers, settings, locale, service, chooseDirectory, supportsRead, supportsProposal }: Parameters<typeof HarnessMemorySettings>[0] &
  { supportsRead: boolean; supportsProposal: boolean }) {
  const t = (zh: string, en: string) => locale.toLowerCase().startsWith("zh") ? zh : en;
  const [snapshot, setSnapshot] = useState<HostPluginSettingsSnapshot>();
  const [draft, setDraft] = useState<Preference>(defaults);
  const [error, setError] = useState("");
  const [choosing, setChoosing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [acceptsEvidence, setAcceptsEvidence] = useState(false);
  useEffect(() => {
    let live = true;
    setAcceptsEvidence(false);
    void service?.("status").then(status => {
      if (live) setAcceptsEvidence((status as { sessionEvidence?: boolean })?.sessionEvidence === true);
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
