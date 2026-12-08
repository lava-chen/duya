import React, { useEffect, useState } from "react";
import type { HostConfigPort, HostModels } from "@duya/ui";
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
  return models.profiles.flatMap(profile => {
    if (!NotebookModelProfileIdSchema.safeParse(profile.id).success) return [];
    if (profile.accountId && !models.accounts.some(account =>
      account.accountId === profile.accountId && account.providerId === profile.providerId)) return [];
    const spec = models.catalog?.find(item => item.providerId === profile.providerId && item.modelId === profile.modelId);
    if (spec?.supportsTools === false) return [];
    return [{ id: profile.id, label: `${spec?.displayName ?? profile.modelId} · ${profile.providerId} · ${profile.id}` }];
  });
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
        <button type="button" className={styles.marginBtn} onClick={() => setRetry(value => value + 1)}>{t("重试", "Retry")}</button></p>
      : !models ? <p role="status">{t("正在读取模型…", "Loading models…")}</p>
      : !options.length ? <p>{t("还没有可用的模型。请先在「设置 → 模型」添加支持工具调用的模型。", "No usable models. Add a model that supports tool calling in Settings → Models.")}</p>
      : <>
        {field(split ? t("快校模型", "Proofreading model") : t("模型", "Model"), fast, setFast)}
        <details open={split || undefined}>
          <summary>{t("高级", "Advanced")}</summary>
          <label><input type="checkbox" checked={split} onChange={event => {
            setSplit(event.currentTarget.checked);
            if (!slow) setSlow(fast);
          }} />{t("为全文审阅单独选择模型", "Use a different model for full review")}</label>
          {split && field(t("全文审阅模型", "Full-review model"), slow, setSlow)}
        </details>
      </>}
    </>}
    <p>{t("快校会把已完成的段落和少量邻文发给所选模型；全文审阅可能发送整篇笔记。仅为当前笔记启用。", "Proofreading sends completed blocks and a little context to the selected model. Full review may send the entire note. Enabled for this note only.")}</p>
    <button type="button" className={styles.marginBtn} disabled={Boolean(config && !selection)} onClick={() => {
      if (config && !selection) return;
      if (selection) {
        try { localStorage.setItem(choiceKey, JSON.stringify(selection)); } catch { /* Optional preference. */ }
      }
      onApply(selection);
    }}>{active ? t("确认切换", "Switch model") : t("同意并启用", "Allow and enable")}</button>
    <button type="button" className={styles.marginBtn} onClick={onDismiss}>{t("取消", "Cancel")}</button>
    {active && <button type="button" className={styles.marginBtn} onClick={onDisable}>{t("关闭 AI", "Turn off AI")}</button>}
  </div>;
}
