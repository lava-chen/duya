import React, { useEffect, useId, useRef, useState } from "react";
import type { HostCatalogModel, HostConfigPort, HostModelInput, HostModels } from "@duya/ui";
import { Button, Dialog, Select, Switch } from "@duya/ui/primitives";
import { SettingsGroup, SettingsRow, SettingsSection } from "@duya/ui/settings";
import { NotebookModelProfileIdSchema } from "../protocol.js";
import type { NotebookModelSelection } from "../engine/notebook-model.js";
import styles from "./notebook.module.css";

const choiceKey = "duya.notebook.model-selection.v1";

function previousChoice(): NotebookModelSelection | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(choiceKey) ?? "null");
    if (NotebookModelProfileIdSchema.safeParse(value?.fast).success &&
        NotebookModelProfileIdSchema.safeParse(value?.slow).success) return value;
  } catch { /* No saved preference. */ }
}

type Route = Pick<HostCatalogModel, "providerId" | "modelId" | "accountId" | "baseUrl">;
type ModelOption = { id: string; label: string; profileIds: string[]; route: Route };

const routeKey = ({ providerId, accountId, modelId, baseUrl }: Route) =>
  JSON.stringify([providerId, accountId ?? null, modelId, baseUrl ?? null]);

function available(models: HostModels, canActivate: boolean) {
  const disabled = new Set(models.disabledModels);
  const options = new Map<string, ModelOption>();
  const findSpec = (route: Route) => models.catalog?.find(item => routeKey(item) === routeKey(route))
    ?? models.catalog?.find(item => !item.accountId && item.providerId === route.providerId
      && item.modelId === route.modelId && item.baseUrl === route.baseUrl);
  const add = (route: Route, profileId?: string) => {
    const key = routeKey(route);
    const spec = findSpec(route);
    if (disabled.has(key) || spec?.supportsTools === false || spec?.enabled === false) return;
    const account = models.accounts.find(item => item.accountId === route.accountId && item.providerId === route.providerId);
    if (route.accountId && !account) return;
    const existing = options.get(key);
    if (existing) {
      if (profileId) existing.profileIds.push(profileId);
      return;
    }
    options.set(key, {
      id: profileId ?? key,
      label: `${spec?.displayName ?? route.modelId} · ${account?.label ?? route.providerId}`,
      profileIds: profileId ? [profileId] : [],
      route,
    });
  };
  for (const profile of models.profiles) {
    if (NotebookModelProfileIdSchema.safeParse(profile.id).success) add(profile, profile.id);
  }
  if (canActivate) {
    for (const account of models.accounts) {
      for (const model of models.catalog ?? []) {
        if (model.providerId === account.providerId && (!model.accountId || model.accountId === account.accountId)) {
          add({ providerId: model.providerId, modelId: model.modelId, accountId: account.accountId, baseUrl: model.baseUrl });
        }
      }
    }
  }
  return [...options.values()];
}

async function resolveOption(config: HostConfigPort, option: ModelOption, preferred: string): Promise<string> {
  const existing = option.profileIds.includes(preferred) ? preferred : option.profileIds[0];
  const { providerId, accountId, modelId, baseUrl } = option.route;
  if (!accountId || !config.activateModel) {
    if (existing) return existing;
    throw new Error("Model activation unavailable");
  }
  const key = routeKey(option.route);
  let id = existing !== "default" ? existing : option.profileIds.find(value => value !== "default");
  if (!id) {
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
    id = "catalog-" + Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
  }
  const input: HostModelInput = { id, providerId, accountId, modelId, baseUrl };
  const result = await config.activateModel(input);
  if (!result.profiles.some(profile => profile.id === id && routeKey(profile) === key)
      || !available(result, true).some(candidate => routeKey(candidate.route) === key)) {
    throw new Error("Model activation was not confirmed");
  }
  return id;
}

const noteConsentKey = "duya.notebook.note-ai.v1";
export type NoteModelConsent = { selection: NotebookModelSelection; fastRoute: string; slowRoute: string };
type SavedConsent = NoteModelConsent & { scope: string };

function savedConsents(): SavedConsent[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(noteConsentKey) ?? "[]");
    return Array.isArray(saved) ? saved.slice(0, 64).filter(entry =>
      typeof entry?.scope === "string" && typeof entry.fastRoute === "string" && typeof entry.slowRoute === "string" &&
      NotebookModelProfileIdSchema.safeParse(entry.selection?.fast).success &&
      NotebookModelProfileIdSchema.safeParse(entry.selection?.slow).success) : [];
  } catch { return []; }
}

export function rememberNoteModelConsent(scope: string, consent?: NoteModelConsent) {
  try {
    const rest = savedConsents().filter(value => value.scope !== scope);
    localStorage.setItem(noteConsentKey, JSON.stringify((consent ? [{ scope, ...consent }, ...rest] : rest).slice(0, 64)));
  } catch { /* Browsing without local storage keeps only the current choice. */ }
}

export async function restoreNoteModelConsent(config: HostConfigPort, scope: string, live: () => boolean) {
  const saved = savedConsents().find(entry => entry.scope === scope);
  if (!saved) return;
  const models = await config.models();
  const options = available(models, Boolean(config.activateModel));
  const match = (id: string, route: string) =>
    options.find(option => option.profileIds.includes(id) && routeKey(option.route) === route);
  const fast = match(saved.selection.fast, saved.fastRoute);
  const slow = match(saved.selection.slow, saved.slowRoute);
  if (!fast || !slow || !live()) return;
  const unchanged = () => live() && savedConsents().some(entry =>
    entry.scope === scope && JSON.stringify(entry) === JSON.stringify(saved));
  if (await resolveOption(config, fast, saved.selection.fast) !== saved.selection.fast || !unchanged()) return;
  if (saved.selection.slow !== saved.selection.fast && await resolveOption(config, slow, saved.selection.slow) !== saved.selection.slow) return;
  if (unchanged()) return saved.selection;
}

function storeChoice(models: NotebookModelSelection): void {
  localStorage.setItem(choiceKey, JSON.stringify(models));
}

function useModelSelection(config?: HostConfigPort, current?: NotebookModelSelection) {
  const [models, setModels] = useState<HostModels>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [initial] = useState(() => current ?? previousChoice());
  const [fast, setFast] = useState(initial?.fast ?? "");
  const [slow, setSlow] = useState(initial?.slow ?? "");
  const [split, setSplit] = useState(Boolean(initial && initial.fast !== initial.slow));
  useEffect(() => {
    if (!config) return;
    let live = true;
    setFailed(false);
    setModels(undefined);
    void config.models().then(value => { if (live) setModels(value); }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [config, retry]);

  const options = models && config ? available(models, Boolean(config.activateModel)) : [];
  const optionFor = (value: string) => options.find(option => option.id === value || option.profileIds.includes(value));
  const fastOption = optionFor(fast);
  const slowOption = split ? optionFor(slow) : fastOption;
  const selection = config && fastOption && slowOption ? { fast, slow: split ? slow : fast } : undefined;
  const [pending, setPending] = useState(false);
  const saving = useRef(false);
  const connected = useRef(config);
  useEffect(() => {
    connected.current = config;
    return () => { connected.current = undefined; };
  }, [config]);
  async function resolve(): Promise<NotebookModelSelection> {
    if (!config || !selection || !fastOption || !slowOption || saving.current) throw new Error("Select an available model");
    saving.current = true;
    setPending(true);
    try {
      const resolvedFast = await resolveOption(config, fastOption, selection.fast);
      if (connected.current !== config) throw new Error("Model connection changed");
      const resolvedSlow = fastOption === slowOption ? resolvedFast : await resolveOption(config, slowOption, selection.slow);
      if (connected.current !== config) throw new Error("Model connection changed");
      // Keep a newly created route selectable without reloading the catalog or firing a model request.
      for (const [requested, actual] of [[fastOption, resolvedFast], [slowOption, resolvedSlow]] as const) {
        setModels(previous => previous && !previous.profiles.some(profile => profile.id === actual)
          ? { ...previous, profiles: [...previous.profiles, { ...requested.route, id: actual }] } : previous);
      }
      setFast(resolvedFast);
      setSlow(resolvedSlow);
      return { selection: { fast: resolvedFast, slow: resolvedSlow }, fastRoute: routeKey(fastOption.route), slowRoute: routeKey(slowOption.route) };
    } finally {
      saving.current = false;
      setPending(false);
    }
  }
  const toggleSplit = (checked: boolean) => {
    setSplit(checked);
    if (!slow) setSlow(fast);
  };
  return { models, failed, options, optionFor, selection, resolve, pending, fast, setFast, slow, setSlow, split, toggleSplit,
    retry: () => setRetry(value => value + 1) };
}

export function NotebookModelSettings({ config, zh }: { config?: HostConfigPort; zh: boolean }) {
  const t = (cn: string, en: string) => zh ? cn : en;
  const id = useId();
  const { models, failed, options, optionFor, selection, resolve, pending, fast, setFast, slow, setSlow, split, toggleSplit, retry } = useModelSelection(config);
  const [saved, setSaved] = useState(previousChoice);
  const [saveFailed, setSaveFailed] = useState(false);
  const unchanged = selection && saved?.fast === selection.fast && saved?.slow === selection.slow;
  const select = (track: string, value: string, update: (id: string) => void) =>
    <Select id={id + track} disabled={pending} value={optionFor(value)?.id ?? ""}
      onChange={event => { setSaveFailed(false); update(event.currentTarget.value); }}>
      <option value="" disabled>{t("选择可用模型", "Choose an available model")}</option>
      {options.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
    </Select>;
  return <SettingsSection title={t("Notebook 模型", "Notebook models")}>
    <SettingsGroup>
      {!config ? <SettingsRow title={t("未连接到 Kernel", "Kernel not connected")}
        description={t("连接后即可选择 Notebook 使用的模型。", "Connect to choose the models Notebook uses.")} />
        : failed ? <SettingsRow title={<span role="alert">{t("读取模型列表失败", "Could not load models")}</span>}
          control={<Button onClick={retry}>{t("重试", "Retry")}</Button>} />
        : !models ? <SettingsRow title={<span role="status">{t("正在读取模型…", "Loading models…")}</span>} />
        : !options.length ? <SettingsRow title={t("还没有可用的模型", "No usable models yet")}
          description={t("请先在「设置 → 模型」添加已启用且支持工具调用的模型。", "Add an enabled model that supports tool calling in Settings → Models.")} />
        : <>
          <SettingsRow title={<label htmlFor={id + "fast"}>{split ? t("快校模型", "Proofreading model") : t("写作辅助模型", "Writing assistance model")}</label>}
            description={t("从已连接账号的可用模型中选择。", "Choose an available model from your connected accounts.")}
            control={select("fast", fast, setFast)} />
          <SettingsRow title={<label htmlFor={id + "split"}>{t("为全文审阅单独选择模型", "Use a different model for full review")}</label>}
            control={<Switch id={id + "split"} checked={split} disabled={pending} onChange={() => { setSaveFailed(false); toggleSplit(!split); }} />} />
          {split && <SettingsRow title={<label htmlFor={id + "slow"}>{t("全文审阅模型", "Full-review model")}</label>}
            control={select("slow", slow, setSlow)} />}
          <SettingsRow title={t("保存 Notebook 偏好", "Save Notebook preferences")}
            description={t("下次为笔记启用 AI 时会预选此设置。保存不会开启 AI、发送笔记或切换正在使用的模型。",
              "Notebook preselects this next time you enable AI. Saving doesn’t enable AI, send notes, or switch an active model.")}
            control={<Button disabled={pending || !selection || Boolean(unchanged)} onClick={async () => {
              if (!selection) return;
              try { const { selection: resolved } = await resolve(); storeChoice(resolved); setSaved(resolved); setSaveFailed(false); }
              catch { setSaveFailed(true); }
            }}>{unchanged ? t("已保存", "Saved") : t("保存", "Save")}</Button>} />
          {saveFailed && <SettingsRow title={<span role="alert">{t("无法保存模型偏好。", "Could not save model preferences.")}</span>} />}
        </>}
    </SettingsGroup>
  </SettingsSection>;
}

export function NotebookModelSelectionPanel({ config, current, active, zh, onApply, onDismiss, onDisable }: {
  config?: HostConfigPort;
  current?: NotebookModelSelection;
  active: boolean;
  zh: boolean;
  onApply(models?: NotebookModelSelection, consent?: NoteModelConsent): void;
  onDismiss(): void;
  onDisable(): void;
}) {
  const t = (cn: string, en: string) => zh ? cn : en;
  const { models, failed, options, optionFor, selection, resolve, pending, fast, setFast, slow, setSlow, split, toggleSplit, retry } = useModelSelection(config, current);
  const [applyFailed, setApplyFailed] = useState(false);
  const field = (label: string, value: string, change: (id: string) => void) => <label>
    {label}
    <select disabled={pending} value={optionFor(value)?.id ?? ""} onChange={event => change(event.currentTarget.value)}>
      <option value="" disabled>{t("选择可用模型", "Choose an available model")}</option>
      {options.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
    </select>
  </label>;
  const apply = async () => {
    if (!config) { onApply(); return; }
    if (!selection) return;
    setApplyFailed(false);
    let result: NoteModelConsent;
    try { result = await resolve(); } catch { setApplyFailed(true); return; }
    try { storeChoice(result.selection); } catch { /* Optional preference. */ }
    onApply(result.selection, result);
  };
  return <Dialog title={t("Notebook AI", "Notebook AI")} className={styles.modelConsent}
    closeLabel={t("关闭弹窗", "Close dialog")} closeDisabled={pending} onClose={onDismiss}
    footer={<>
      {active && <Button disabled={pending} onClick={onDisable}>{t("关闭 AI", "Turn off AI")}</Button>}
      <Button disabled={pending} onClick={onDismiss}>{t("取消", "Cancel")}</Button>
      <Button className="duya-dialog-primary" disabled={pending || Boolean(config && !selection)} onClick={() => void apply()}>
        {active ? t("确认切换", "Switch model") : t("同意并启用", "Allow and enable")}
      </Button>
    </>}>
    {config && <>
      {failed ? <p role="alert">{t("读取模型列表失败。", "Could not load models.")}{" "}
        <button type="button" className={styles.marginBtn} onClick={retry}>{t("重试", "Retry")}</button></p>
      : !models ? <p role="status">{t("正在读取模型…", "Loading models…")}</p>
      : !options.length ? <p>{t("还没有可用的模型。请先在「设置 → 模型」添加支持工具调用的模型。", "No usable models. Add a model that supports tool calling in Settings → Models.")}</p>
      : <>
        {field(split ? t("快校模型", "Proofreading model") : t("模型", "Model"), fast, setFast)}
        <details open={split || undefined}>
          <summary>{t("高级", "Advanced")}</summary>
          <label><input type="checkbox" checked={split} disabled={pending} onChange={event => toggleSplit(event.currentTarget.checked)} />{t("为全文审阅单独选择模型", "Use a different model for full review")}</label>
          {split && field(t("全文审阅模型", "Full-review model"), slow, setSlow)}
        </details>
      </>}
    </>}
    <p>{t("快校会发送已完成的段落和少量邻文；主动全文审阅可能发送整篇笔记。此选择只对当前笔记生效，换模型或关闭 AI 可随时调整。", "Proofreading sends completed blocks and a little context. A full review you request may send the entire note. This choice applies to the current note only and can be changed at any time.")}</p>
    {applyFailed && <p role="alert">{t("无法启用所选模型。请检查模型设置后重试。", "Could not activate the selected model. Check model settings and retry.")}</p>}
  </Dialog>;
}
