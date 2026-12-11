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
  const [saved, setSaved] = useState(false);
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
  const edit = (patch: Partial<Preference>) => { setSaved(false); setDraft(current => ({ ...current, ...patch })); };
  const toggle = (key: "enabled" | "readPersonal" | "readWorkspace" | "contribute" | "propose", label: string, disabled = false, description?: string) =>
    <SettingsRow title={label} description={description} control={<Switch aria-label={label} checked={draft[key]} disabled={busy || disabled}
      onChange={event => edit({ [key]: event.currentTarget.checked })} />} />;
  async function save() {
    if (!snapshot || busy) return;
    setBusy(true);
    try {
      setError("");
      const next = await settings.save(snapshot.revision, { ...snapshot.value, memory: draft });
      setSnapshot(next); setSaved(true);
    } catch (cause) { setError(cause instanceof Error ? cause.message : t("保存失败。", "Could not save.")); }
    finally { setBusy(false); }
  }
  return <SettingsSection title={t("长期记忆", "Memory")}>
    <SettingsGroup>
      {!snapshot ? <SettingsRow title={error || t("正在读取授权…", "Loading permissions…")} control={error ?
        <Button onClick={() => setReload(value => value + 1)}>{t("重试", "Retry")}</Button> : undefined} /> : <>
        {toggle("enabled", t("使用长期记忆", "Use long-term memory"))}
        <SettingsRow title={t("记忆提供方", "Memory provider")} control={<Select aria-label={t("记忆提供方", "Memory provider")}
          disabled={!draft.enabled || busy} value={draft.providerId} onChange={event =>
            edit({ providerId: event.currentTarget.value, readPersonal: false, readWorkspace: false, contribute: false, propose: false })}>
          <option value="">{t("选择提供方", "Choose a provider")}</option>
          {draft.providerId && !selected && <option disabled value={draft.providerId}>{draft.providerId} · {t("不可用", "Unavailable")}</option>}
          {eligible.map(provider => <option key={provider.id} value={provider.id}>{provider.name ?? provider.id}</option>)}
        </Select>} />
        {supportsRead && toggle("readPersonal", t("读取个人记忆", "Read personal memory"), !draft.enabled || !selectionSupportsRead)}
        {supportsRead && toggle("readWorkspace", t("读取工作区记忆", "Read workspace memory"), !draft.enabled || !selectionSupportsRead)}
        {toggle("contribute", t("允许整理会话", "Allow session contribution"), !acceptsEvidence || !draft.enabled || !selected,
          acceptsEvidence ? t("仅整理保存授权后在这个工作区新建的会话。", "Only new sessions in this authorized workspace can contribute.")
            : t("当前 Host 尚未接通会话导出。", "Session export is not available on this Host."))}
        {supportsProposal && toggle("propose", t("提出记忆更新", "Propose memory updates"), true, t("当前 Host 尚未接通提议的会话证据。", "Proposal evidence is not available on this Host."))}
        {(draft.readWorkspace || draft.contribute || draft.propose) && <SettingsRow title={t("授权工作区", "Authorized workspace")}
          description={draft.workspace || t("未选择工作区", "No workspace selected")}
          control={<Button disabled={!chooseDirectory || busy} onClick={() => { void chooseDirectory?.().then(value => {
            if (value) edit({ workspace: value });
          }, () => setError(t("无法选择工作区。", "Could not select workspace."))); }}>{t("选择文件夹", "Choose folder")}</Button>} />}
        <SettingsRow title={t("保存记忆授权", "Save memory permissions")}
          control={<Button disabled={busy || (draft.enabled && (!selected ||
            ((draft.readWorkspace || draft.contribute || draft.propose) && !draft.workspace)))}
            onClick={() => void save()}>{saved ? t("已保存", "Saved") : t("保存", "Save")}</Button>} />
        {error && <SettingsRow title={<span role="alert">{error}</span>}
          control={<Button onClick={() => setReload(value => value + 1)}>{t("重新读取", "Reload")}</Button>} />}
      </>}
    </SettingsGroup>
  </SettingsSection>;
}
