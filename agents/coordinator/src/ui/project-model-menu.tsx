import React, { useEffect, useState } from "react";
import { Icon, Menu, MenuItem, MenuSearch, MenuSectionLabel } from "@duya/ui/primitives";
import type { HostConfigPort, HostModels } from "@duya/ui";
import { isWorkerModelProfile } from "../worker-model-profile.js";
import styles from "./coordinator-composer.module.css";

export function ProjectModelMenu({ config, profile, zh, disabled, select }: {
  config: HostConfigPort;
  profile: string;
  zh: boolean;
  disabled: boolean;
  select(id: string): Promise<void>;
}) {
  const t = (en: string, cn: string) => zh ? cn : en;
  const [models, setModels] = useState<HostModels>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let live = true;
    setLoading(true);
    setError("");
    void config.models().then(result => {
      if (live) { setModels(result); setLoading(false); }
    }, () => {
      if (live) { setError(zh ? "无法读取模型配置。" : "Could not load model profiles."); setLoading(false); }
    });
    return () => { live = false; };
  }, [config, revision, zh]);
  const options = (models?.profiles ?? []).flatMap(item => {
    if (!isWorkerModelProfile(item.id)) return [];
    const account = models?.accounts.find(candidate => candidate.accountId === item.accountId
      && candidate.providerId === item.providerId);
    if (item.accountId && !account) return [];
    const catalog = models?.catalog?.find(model => model.providerId === item.providerId && model.modelId === item.modelId);
    if (catalog?.supportsTools === false) return [];
    return [{ id: item.id, name: catalog?.displayName ?? item.modelId, account: account?.label ?? "" }];
  });
  // A connected account may supply an inferred default without a saved profile.
  if (!options.some(item => item.id === "default")) {
    options.unshift({ id: "default", name: t("Default model", "默认模型"), account: "" });
  }
  const current = options.find(option => option.id === profile)?.name ?? profile;
  const needle = search.trim().toLowerCase();
  const visible = options.filter(option => `${option.name} ${option.account} ${option.id}`.toLowerCase().includes(needle));
  return <Menu label={t("Project model", "项目模型")} placement="top-end"
    triggerClassName={`duya-menu-trigger ${styles.modelTrigger}`}
    trigger={<><span title={current}>{current}</span><Icon name="chevronDown" size="sm" /></>}>
    <MenuSearch value={search} onChange={setSearch} label={t("Search models", "搜索模型")}
      placeholder={t("Search models", "搜索模型")} />
    {disabled && <MenuSectionLabel>{t("Finish the current turn before switching", "当前轮次结束后可切换")}</MenuSectionLabel>}
    {loading && <MenuSectionLabel>{t("Loading models…", "正在读取模型…")}</MenuSectionLabel>}
    {error && <div className="duya-menu-section" role="alert">{error}</div>}
    {visible.map(option => <MenuItem key={option.id} checked={option.id === profile}
      disabled={disabled || loading || Boolean(error)} title={option.id}
      onClick={() => { if (option.id !== profile) void select(option.id); }}>
      <span className="duya-menu-label">{option.name}</span>
      {option.account && <span className="duya-menu-value">{option.account}</span>}
    </MenuItem>)}
    {!loading && !error && !visible.length && <MenuSectionLabel>{t("No matching models", "没有匹配的模型")}</MenuSectionLabel>}
    <MenuItem icon="refresh" keepOpen disabled={loading} onClick={() => setRevision(value => value + 1)}>
      {t("Refresh model profiles", "刷新模型配置")}
    </MenuItem>
  </Menu>;
}
