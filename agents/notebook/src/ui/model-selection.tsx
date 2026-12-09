import React, { useEffect, useId, useState } from "react";
import type { HostConfigPort, HostModels } from "@duya/ui";
import { Button, Select, Switch } from "@duya/ui/primitives";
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

function available(models: HostModels) {
  const disabled = new Set(models.disabledModels);
  return models.profiles.flatMap(profile => {
    if (disabled.has(JSON.stringify([profile.providerId, profile.accountId ?? null, profile.modelId, profile.baseUrl ?? null]))) return [];
    if (!NotebookModelProfileIdSchema.safeParse(profile.id).success) return [];
    if (profile.accountId && !models.accounts.some(account =>
      account.accountId === profile.accountId && account.providerId === profile.providerId)) return [];
    const spec = models.catalog?.find(item => item.providerId === profile.providerId && item.modelId === profile.modelId
      && (!item.accountId || item.accountId === profile.accountId)
      && (item.baseUrl ?? undefined) === (profile.baseUrl ?? undefined));
    if (spec?.supportsTools === false || spec?.enabled === false) return [];
    return [{ id: profile.id, label: `${spec?.displayName ?? profile.modelId} · ${profile.providerId} · ${profile.id}` }];
  });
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

  const options = models ? available(models) : [];
  const selection = config && options.some(option => option.id === fast)
    && (!split || options.some(option => option.id === slow)) ? { fast, slow: split ? slow : fast } : undefined;
  const toggleSplit = (checked: boolean) => {
    setSplit(checked);
    if (!slow) setSlow(fast);
  };
  return { models, failed, options, selection, fast, setFast, slow, setSlow, split, toggleSplit,
    retry: () => setRetry(value => value + 1) };
}

export function NotebookModelSettings({ config, zh }: { config?: HostConfigPort; zh: boolean }) {
  const t = (cn: string, en: string) => zh ? cn : en;
  const id = useId();
  const { models, failed, options, selection, fast, setFast, slow, setSlow, split, toggleSplit, retry } = useModelSelection(config);
  const [saved, setSaved] = useState(previousChoice);
  const [saveFailed, setSaveFailed] = useState(false);
  const unchanged = selection && saved?.fast === selection.fast && saved?.slow === selection.slow;
  const select = (track: string, value: string, update: (id: string) => void) =>
    <Select id={id + track} value={options.some(option => option.id === value) ? value : ""}
      onChange={event => { setSaveFailed(false); update(event.currentTarget.value); }}>
      <option value="" disabled>{t("选择已配置的模型", "Choose a configured model")}</option>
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
            description={t("从 Kernel 已配置的模型中选择。", "Choose a model already configured in Kernel.")}
            control={select("fast", fast, setFast)} />
          <SettingsRow title={<label htmlFor={id + "split"}>{t("为全文审阅单独选择模型", "Use a different model for full review")}</label>}
            control={<Switch id={id + "split"} checked={split} onChange={() => { setSaveFailed(false); toggleSplit(!split); }} />} />
          {split && <SettingsRow title={<label htmlFor={id + "slow"}>{t("全文审阅模型", "Full-review model")}</label>}
            control={select("slow", slow, setSlow)} />}
          <SettingsRow title={t("保存 Notebook 偏好", "Save Notebook preferences")}
            description={t("下次为笔记启用 AI 时会预选此设置。保存不会开启 AI、发送笔记或切换正在使用的模型。",
              "Notebook preselects this next time you enable AI. Saving doesn’t enable AI, send notes, or switch an active model.")}
            control={<Button disabled={!selection || Boolean(unchanged)} onClick={() => {
              if (!selection) return;
              try { storeChoice(selection); setSaved(selection); setSaveFailed(false); }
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
  onApply(models?: NotebookModelSelection): void;
  onDismiss(): void;
  onDisable(): void;
}) {
  const t = (cn: string, en: string) => zh ? cn : en;
  const { models, failed, options, selection, fast, setFast, slow, setSlow, split, toggleSplit, retry } = useModelSelection(config, current);
  const field = (label: string, value: string, change: (id: string) => void) => <label>
    {label}
    <select value={options.some(option => option.id === value) ? value : ""} onChange={event => change(event.currentTarget.value)}>
      <option value="" disabled>{t("选择已配置的模型", "Choose a configured model")}</option>
      {options.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
    </select>
  </label>;
  return <div className={styles.modelConsent} role="group" aria-label={t("启用模型辅助", "Enable model assistance")}
    onKeyDown={event => { if (event.key === "Escape") onDismiss(); }}>
    {config && <>
      {failed ? <p role="alert">{t("读取模型列表失败。", "Could not load models.")}{" "}
        <button type="button" className={styles.marginBtn} onClick={retry}>{t("重试", "Retry")}</button></p>
      : !models ? <p role="status">{t("正在读取模型…", "Loading models…")}</p>
      : !options.length ? <p>{t("还没有可用的模型。请先在「设置 → 模型」添加支持工具调用的模型。", "No usable models. Add a model that supports tool calling in Settings → Models.")}</p>
      : <>
        {field(split ? t("快校模型", "Proofreading model") : t("模型", "Model"), fast, setFast)}
        <details open={split || undefined}>
          <summary>{t("高级", "Advanced")}</summary>
          <label><input type="checkbox" checked={split} onChange={event => toggleSplit(event.currentTarget.checked)} />{t("为全文审阅单独选择模型", "Use a different model for full review")}</label>
          {split && field(t("全文审阅模型", "Full-review model"), slow, setSlow)}
        </details>
      </>}
    </>}
    <p>{t("快校会把已完成的段落和少量邻文发给所选模型；全文审阅可能发送整篇笔记。仅为当前笔记启用。", "Proofreading sends completed blocks and a little context to the selected model. Full review may send the entire note. Enabled for this note only.")}</p>
    <button type="button" className={styles.marginBtn} disabled={Boolean(config && !selection)} onClick={() => {
      if (config && !selection) return;
      if (selection) {
        try { storeChoice(selection); } catch { /* Optional preference. */ }
      }
      onApply(selection);
    }}>{active ? t("确认切换", "Switch model") : t("同意并启用", "Allow and enable")}</button>
    <button type="button" className={styles.marginBtn} onClick={onDismiss}>{t("取消", "Cancel")}</button>
    {active && <button type="button" className={styles.marginBtn} onClick={onDisable}>{t("关闭 AI", "Turn off AI")}</button>}
  </div>;
}
