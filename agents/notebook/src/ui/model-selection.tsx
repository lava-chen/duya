import React, { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { ModelPicker, activateCatalogModel, catalogModelOptions, modelRouteKey as routeKey } from "@duya/ui";
import type { CatalogModelOption, HostConfigPort, HostModels } from "@duya/ui";
import { Button, Switch } from "@duya/ui/primitives";
import { SettingsGroup, SettingsRow, SettingsSection } from "@duya/ui/settings";
import { NotebookModelProfileIdSchema } from "../protocol.js";
import type { NotebookModelSelection } from "../engine/notebook-model.js";

const choiceKey = "duya.notebook.model-selection.v1";

function previousChoice(): NotebookModelSelection | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(choiceKey) ?? "null");
    if (NotebookModelProfileIdSchema.safeParse(value?.fast).success &&
        NotebookModelProfileIdSchema.safeParse(value?.slow).success) return value;
  } catch { /* No saved preference. */ }
}

type ModelOption = CatalogModelOption & { label: string };

function available(models: HostModels, canActivate: boolean): ModelOption[] {
  return catalogModelOptions(models, canActivate).flatMap(option => {
    const profileIds = option.profileIds.filter(id => NotebookModelProfileIdSchema.safeParse(id).success);
    return canActivate || profileIds.length ? [{ ...option, profileIds, id: profileIds[0] ?? option.id,
      label: `${option.name} · ${option.accountLabel}` }] : [];
  });
}

async function resolveOption(config: HostConfigPort, option: ModelOption, preferred: string) {
  return (await activateCatalogModel(config, { ...option, id: routeKey(option.route) }, preferred)).id;
}

const enabledKey = "duya.notebook.ai-enabled.v1";
// Retain previously saved model route bindings across upgrades.
const bindingKey = "duya.notebook.ai-consent.v1";
const settingsEvent = "duya:notebook-ai-settings";
type ModelBinding = { selection: NotebookModelSelection; fastRoute: string; slowRoute: string };

function readSetting(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function snapshotSettings() {
  return JSON.stringify([readSetting(enabledKey), readSetting(choiceKey), readSetting(bindingKey)]);
}

function subscribeSettings(onChange: () => void) {
  window.addEventListener(settingsEvent, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(settingsEvent, onChange);
    window.removeEventListener("storage", onChange);
  };
}

export function useNotebookAiSettings() {
  const version = useSyncExternalStore(subscribeSettings, snapshotSettings, () => "[null,null,null]");
  return { version, enabled: readSetting(enabledKey) !== "false" };
}

function storedBinding(): ModelBinding | undefined {
  try {
    const saved = JSON.parse(readSetting(bindingKey) ?? "null");
    if (typeof saved?.fastRoute === "string" && typeof saved?.slowRoute === "string" &&
        NotebookModelProfileIdSchema.safeParse(saved.selection?.fast).success &&
        NotebookModelProfileIdSchema.safeParse(saved.selection?.slow).success) return saved;
  } catch { /* No saved binding. */ }
}

export async function resolveNotebookAiModels(config: HostConfigPort, live: () => boolean) {
  const bound = storedBinding();
  const preferred = previousChoice() ?? bound?.selection;
  const options = available(await config.models(), Boolean(config.activateModel));
  const match = (id: string, pinned?: string) =>
    options.find(option => option.profileIds.includes(id) && (!pinned || routeKey(option.route) === pinned));
  // Never guess between distinct providers or silently switch a saved endpoint.
  const only = options.length === 1 ? options[0] : undefined;
  const fast = preferred ? match(preferred.fast, bound?.selection.fast === preferred.fast ? bound.fastRoute : undefined) : only;
  const slow = preferred ? match(preferred.slow, bound?.selection.slow === preferred.slow ? bound.slowRoute : undefined) : only;
  if (!fast || !slow || !live()) return;
  const fastId = await resolveOption(config, fast, preferred?.fast ?? fast.id);
  if (!live()) return;
  const slowId = fast === slow ? fastId : await resolveOption(config, slow, preferred?.slow ?? slow.id);
  if (live()) return { fast: fastId, slow: slowId };
}

function storeChoice(binding: ModelBinding): void {
  localStorage.setItem(choiceKey, JSON.stringify(binding.selection));
  localStorage.setItem(bindingKey, JSON.stringify(binding));
  window.dispatchEvent(new Event(settingsEvent));
}

function useModelSelection(config?: HostConfigPort) {
  const [models, setModels] = useState<HostModels>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [initial] = useState(() => previousChoice() ?? storedBinding()?.selection);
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
  async function resolve(): Promise<ModelBinding> {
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
  const { enabled } = useNotebookAiSettings();
  const [switchFailed, setSwitchFailed] = useState(false);
  const { models, failed, options, optionFor, selection, resolve, pending, fast, setFast, slow, setSlow, split, toggleSplit, retry } = useModelSelection(config);
  const [saved, setSaved] = useState(previousChoice);
  const [saveFailed, setSaveFailed] = useState(false);
  const binding = storedBinding();
  const pinned = (id: string, route: string | undefined) => {
    const option = optionFor(id);
    return option && routeKey(option.route) === route;
  };
  const unchanged = selection && saved?.fast === selection.fast && saved?.slow === selection.slow &&
    pinned(selection.fast, binding?.fastRoute) && pinned(selection.slow, binding?.slowRoute);
  const select = (track: string, value: string, update: (id: string) => void) =>
    <ModelPicker id={id + track} disabled={pending} value={optionFor(value)?.id ?? ""}
      placeholder={t("选择可用模型", "Choose an available model")}
      options={options.map(option => ({ id: option.id, name: option.label }))}
      onChange={next => { setSaveFailed(false); update(next); }} />;
  return <SettingsSection title={t("Notebook 模型", "Notebook models")}>
    <SettingsGroup>
      <SettingsRow title={<label htmlFor={id + "enabled"}>{t("AI 写作辅助", "AI writing assistance")}</label>}
        description={t("默认开启。回车或句末停顿会将刚写完的段落和少量邻文交给所选模型；主动全文检查或输入草稿指令可能发送整篇。仅打开笔记不会发送内容。",
          "On by default. At a paragraph or sentence break, Notebook sends the completed passage and limited context to your selected model. Requesting full review or a draft may send the entire note. Opening a note does not send its contents.")}
        control={<Switch id={id + "enabled"} checked={enabled} onChange={() => {
          try {
            localStorage.setItem(enabledKey, String(!enabled));
            window.dispatchEvent(new Event(settingsEvent));
            setSwitchFailed(false);
          } catch { setSwitchFailed(true); }
        }} />} />
      {switchFailed && <SettingsRow title={<span role="alert">{t("无法保存 AI 开关。", "Could not save the AI setting.")}</span>} />}
      {!config ? <SettingsRow title={t("未连接到 Kernel", "Kernel not connected")}
        description={t("连接后即可选择 Notebook 使用的模型。", "Connect to choose the models Notebook uses.")} />
        : failed ? <SettingsRow title={<span role="alert">{t("读取模型列表失败", "Could not load models")}</span>}
          control={<Button onClick={retry}>{t("重试", "Retry")}</Button>} />
        : !models ? <SettingsRow title={<span role="status">{t("正在读取模型…", "Loading models…")}</span>} />
        : !options.length ? <SettingsRow title={t("还没有可用的模型", "No usable models yet")}
          description={t("请先在「设置 → 模型」添加已启用且支持工具调用的模型。", "Add an enabled model that supports tool calling in Settings → Models.")} />
        : <>
          <SettingsRow title={<label htmlFor={id + "fast"}>{split ? t("快校模型", "Proofreading model") : t("写作辅助模型", "Writing assistance model")}</label>}
            description={t("从已连接账号的可用模型中选择。只有一个可用模型时，Notebook 自动使用它。", "Choose a model from your connected accounts. If only one model is available, Notebook uses it automatically.")}
            control={select("fast", fast, setFast)} />
          <SettingsRow title={<label htmlFor={id + "split"}>{t("为全文审阅单独选择模型", "Use a different model for full review")}</label>}
            control={<Switch id={id + "split"} checked={split} disabled={pending} onChange={() => { setSaveFailed(false); toggleSplit(!split); }} />} />
          {split && <SettingsRow title={<label htmlFor={id + "slow"}>{t("全文审阅模型", "Full-review model")}</label>}
            control={select("slow", slow, setSlow)} />}
          <SettingsRow title={t("保存 Notebook 偏好", "Save Notebook preferences")}
            description={t("保存后立即切换 Notebook 使用的模型，保存本身不会发送笔记内容。",
              "Saving changes the model Notebook uses. It does not send note contents.")}
            control={<Button disabled={pending || !selection || Boolean(unchanged)} onClick={async () => {
              if (!selection) return;
              try { const binding = await resolve(); storeChoice(binding); setSaved(binding.selection); setSaveFailed(false); }
              catch { setSaveFailed(true); }
            }}>{unchanged ? t("已保存", "Saved") : t("保存", "Save")}</Button>} />
          {saveFailed && <SettingsRow title={<span role="alert">{t("无法保存模型偏好。", "Could not save model preferences.")}</span>} />}
        </>}
    </SettingsGroup>
  </SettingsSection>;
}
