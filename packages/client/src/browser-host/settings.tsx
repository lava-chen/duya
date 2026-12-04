import { ModelPicker } from "@duya/ui/agent";
import { Button, Input, Select, Switch } from "@duya/ui/primitives";
import { SettingsDialog, SettingsGroup, SettingsLayout, SettingsRow, SettingsSection as Section } from "@duya/ui/settings";
import React, { useEffect, useState } from "react";
import type { ModelInput, Models, PluginItem } from "./configuration";
import type { Theme } from "@duya/ui";

export type SettingsSection = "models" | "kernel" | "appearance" | "plugins";

export const settingsSections: ReadonlyArray<readonly [SettingsSection, string, string]> = [
  ["models", "Models & providers", "模型与 Provider"],
  ["kernel", "Kernel", "Kernel"],
  ["appearance", "Appearance", "外观"],
  ["plugins", "Plug-ins", "插件"],
];

type SettingsProps = {
  section: SettingsSection;
  safeUi: boolean; setSafeUi(enabled: boolean): void;
  zh: boolean; theme: Theme; setTheme(theme: Theme): void;
  locale: string; setLocale(locale: string): void;
  address?: string; connecting: boolean; embedded?: boolean; reconnect(restart: boolean): void; plugins: PluginItem[];
  connectExternal(address: string, token: string): void;
  useLocal(): void;
  openDiagnostics?: () => void;
  toggle(id: string, enabled: boolean): Promise<void>;
  loadModels?: () => Promise<Models>; saveModel?: (input: ModelInput) => Promise<Models>;
  pluginSettings?: React.ReactNode;
};

const emptyProfile = { id: "default", modelId: "", accountId: "", baseUrl: "" };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export function Settings(props: SettingsProps) {
  const { zh, loadModels, saveModel } = props;
  const t = (en: string, cn: string) => zh ? cn : en;
  const [models, setModels] = useState<Models>();
  const [notice, setNotice] = useState("");
  const [loadError, setLoadError] = useState("");
  const [editError, setEditError] = useState("");
  const [pluginError, setPluginError] = useState("");
  const [pending, setPending] = useState(false);
  const [defaultError, setDefaultError] = useState("");
  const [selectingDefault, setSelectingDefault] = useState(false);
  const [pendingPlugin, setPendingPlugin] = useState<string>();
  const [externalOpen, setExternalOpen] = useState(false);
  const [endpoint, setEndpoint] = useState("");
  const [token, setToken] = useState("");
  const [editor, setEditor] = useState<{ editing: boolean; profile: typeof emptyProfile }>();

  useEffect(() => {
    let live = true;
    setModels(undefined); setLoadError("");
    if (loadModels) void loadModels().then(
      result => { if (live) setModels(result); },
      error => { if (live) setLoadError(message(error)); },
    );
    return () => { live = false; };
  }, [loadModels]);

  const accounts = models?.accounts ?? [];
  const profiles = models?.profiles ?? [];
  const defaultProfile = profiles.find(profile => profile.id === "default");
  const namedProfiles = profiles.filter(profile => profile.id !== "default" && !profile.legacy && profile.accountId);
  const matchesDefault = namedProfiles.find(profile => defaultProfile && profile.providerId === defaultProfile.providerId
    && profile.accountId === defaultProfile.accountId && profile.modelId === defaultProfile.modelId && profile.baseUrl === defaultProfile.baseUrl);
  const account = accounts.find(a => a.accountId === editor?.profile.accountId);
  const [, title, chineseTitle] = settingsSections.find(([id]) => id === props.section)!;
  const closeEditor = () => { if (!pending) setEditor(undefined); };
  const closeExternal = () => { setToken(""); setExternalOpen(false); };
  const updateProfile = (value: Partial<typeof emptyProfile>) =>
    setEditor(previous => previous && { ...previous, profile: { ...previous.profile, ...value } });

  return <SettingsLayout title={t(title, chineseTitle)}>
    {props.section === "models" && <Section title={t("Profiles", "模型配置")}>
      <SettingsGroup>
        {namedProfiles.length > 0 && <SettingsRow title={t("Default model", "默认模型")}
          description={defaultProfile ? `${defaultProfile.providerId} / ${defaultProfile.modelId}` : undefined}
          control={<ModelPicker label={t("Default model", "默认模型")} value={matchesDefault?.id ?? ""}
            placeholder={t("Choose a saved profile", "选择已有配置")}
            options={namedProfiles.map(profile => ({ id: profile.id, name: profile.id }))}
            disabled={selectingDefault || defaultProfile?.legacy || !saveModel}
            onChange={id => {
              const profile = namedProfiles.find(item => item.id === id);
              if (!profile?.accountId || !saveModel) return;
              setSelectingDefault(true); setDefaultError(""); setNotice("");
              void saveModel({ id: "default", providerId: profile.providerId, modelId: profile.modelId, accountId: profile.accountId, baseUrl: profile.baseUrl })
                .then(value => { setModels(value); setNotice(t("Default model saved.", "默认模型已保存。")); })
                .catch(error => setDefaultError(message(error))).finally(() => setSelectingDefault(false));
            }} />} />}

        <SettingsRow title={t("Model profiles", "模型配置")}
          description={!loadModels ? t("Connect to Kernel to manage models.", "连接 Kernel 后可管理模型。")
            : models && !accounts.length ? t("Add a provider account in Duya CLI first.", "请先在 Duya CLI 添加 Provider 账户。") : undefined} control={<Button disabled={!accounts.length || !saveModel} onClick={() => {
            setNotice(""); setEditError("");
            setEditor({ editing: false, profile: { ...emptyProfile, id: models?.profiles.some(p => p.id === "default") ? "" : "default" } });
          }}>{t("Add profile", "添加配置")}</Button>} />
        {models?.profiles.map(item => <SettingsRow key={item.id} title={item.id} description={`${item.providerId} / ${item.modelId}`} control={!item.legacy && <Button aria-label={t(`Edit ${item.id}`, `编辑 ${item.id}`)} onClick={() => {
            setNotice(""); setEditError("");
            setEditor({ editing: true, profile: { id: item.id, modelId: item.modelId, accountId: item.accountId ?? "", baseUrl: item.baseUrl ?? "" } });
          }}>{t("Edit", "编辑")}</Button>} />)}
      </SettingsGroup>
      {defaultError && <p role="alert">{defaultError}</p>}
      {loadError && <p role="alert">{loadError}</p>}
      {notice && <p role="status">{notice}</p>}
    </Section>}
    {props.section === "kernel" && <Section title={t("Connection", "连接")}>
      <SettingsGroup>
        <SettingsRow title={t("Connection", "连接")} description={<span role="status">
          {props.connecting ? t("Connecting…", "连接中…") : props.address ? t("Kernel connected", "Kernel 已连接") : t("Kernel offline", "Kernel 未连接")}
          {props.address && ` · ${props.address}`}
        </span>} control={<Button disabled={props.connecting} onClick={() => props.reconnect(false)}>{t("Reconnect", "重新连接")}</Button>} />
        <SettingsRow title={t("External Kernel", "外部 Kernel")} control={<Button onClick={() => setExternalOpen(true)}>{t("Configure", "配置")}</Button>} />
        <SettingsRow title={t("Local defaults", "本机默认连接")} control={<Button disabled={props.connecting} onClick={props.useLocal}>{t("Use local defaults", "使用本机默认连接")}</Button>} />
        <SettingsRow title={t("Actor diagnostics", "Actor 诊断")}
          description={t("Inspect raw Kernel records, usage and limits.", "查看 Kernel 原始记录、用量和限额。")}
          control={<Button disabled={!props.openDiagnostics} onClick={props.openDiagnostics}>{t("Open diagnostics", "打开诊断")}</Button>} />
        {props.embedded && <SettingsRow title={t("Local Kernel process", "本机 Kernel 进程")} control={<Button disabled={props.connecting} onClick={() => props.reconnect(true)}>{t("Restart", "重启")}</Button>} />}
      </SettingsGroup>
    </Section>}
    {props.section === "appearance" && <Section title={t("Preferences", "偏好")}>
      <SettingsGroup>
        <SettingsRow title={t("Theme", "主题")} control={<Select aria-label={t("Theme", "主题")} value={props.theme} onChange={e => props.setTheme(e.target.value as Theme)}>
            <option value="system">{t("System", "跟随系统")}</option><option value="light">{t("Light", "浅色")}</option><option value="dark">{t("Dark", "深色")}</option>
          </Select>} />
        <SettingsRow title={t("Language", "语言")} control={<Select aria-label={t("Language", "语言")} value={props.locale} onChange={e => props.setLocale(e.target.value)}>
            <option value="system">{t("System", "跟随系统")}</option><option value="en">English</option><option value="zh">中文</option>
          </Select>} />
        <SettingsRow title={t("Safe UI", "安全界面模式")}
          description={t("Use the default layout and ignore plug-in theme overrides.", "使用默认布局，不应用插件的主题覆写。")}
          control={<Switch aria-label={t("Safe UI", "安全界面模式")} checked={props.safeUi} onChange={event => props.setSafeUi(event.target.checked)} />} />
      </SettingsGroup>
    </Section>}
    {props.section === "plugins" && <Section title={t("Harness configuration", "Harness 配置")}>
      <p>{t("Place the plug-in directory under the connected Kernel’s plugins/ directory, then reconnect in Kernel settings. Enable the discovered plug-in below.", "将插件目录放入所连接 Kernel 数据目录的 plugins/ 下，然后到 Kernel 设置重新连接。在下方启用发现的插件。")}</p>
      {props.plugins.length ? <SettingsGroup>
        {props.plugins.map(item => <SettingsRow key={item.id} title={item.name} control={<Switch aria-label={item.name} checked={item.enabled} disabled={pendingPlugin !== undefined} onChange={event => {
            setPluginError(""); setPendingPlugin(item.id);
            void props.toggle(item.id, event.target.checked).catch(error => setPluginError(message(error))).finally(() => setPendingPlugin(undefined));
          }} />} />)}
      </SettingsGroup> : <p>{t("No plug-ins available.", "暂无可用插件。")}</p>}
      {pluginError && <p role="alert">{pluginError}</p>}
      {props.pluginSettings}
    </Section>}
    {editor && <SettingsDialog title={editor.editing ? t("Edit model profile", "编辑模型配置") : t("Add model profile", "添加模型配置")} onClose={closeEditor}>
      <form className="duya-settings-fields" onSubmit={async event => {
        event.preventDefault();
        if (!account || !saveModel || pending) return;
        setPending(true); setEditError("");
        try {
          setModels(await saveModel({ ...editor.profile, providerId: account.providerId }));
          setEditor(undefined); setNotice(t("Model profile saved.", "模型配置已保存。"));
        } catch (error) { setEditError(message(error)); } finally { setPending(false); }
      }}>
        <label>{t("Profile ID", "配置 ID")}<Input value={editor.profile.id} onChange={e => updateProfile({ id: e.target.value })} readOnly={editor.editing} required /></label>
        <label>{t("Provider account", "Provider 账户")}<Select value={editor.profile.accountId} onChange={e => updateProfile({ accountId: e.target.value })} required>
          <option value="">{t("Choose an account", "选择账户")}</option>
          {accounts.map(a => <option key={a.accountId} value={a.accountId}>{a.providerId} · {a.label}</option>)}
        </Select></label>
        <label>{t("Model ID", "模型 ID")}<Input value={editor.profile.modelId} onChange={e => updateProfile({ modelId: e.target.value })} required /></label>
        <label>{t("Base URL (optional)", "Base URL（可选）")}<Input value={editor.profile.baseUrl} onChange={e => updateProfile({ baseUrl: e.target.value })} /></label>
        {editError && <p role="alert">{editError}</p>}
        <div className="duya-settings-actions">
          <Button onClick={closeEditor} disabled={pending}>{t("Cancel", "取消")}</Button>
          <Button type="submit" disabled={pending || !account || !saveModel}>{t("Save profile", "保存配置")}</Button>
        </div>
      </form>
    </SettingsDialog>}
    {externalOpen && <SettingsDialog title={t("External Kernel", "外部 Kernel")} onClose={closeExternal}>
      <form className="duya-settings-fields" onSubmit={event => {
        event.preventDefault();
        props.connectExternal(endpoint.trim(), token.trim());
        closeExternal();
      }}>
        <label>{t("WebSocket address", "WebSocket 地址")}<Input value={endpoint} onChange={e => setEndpoint(e.target.value)} placeholder="wss://kernel.example" required /></label>
        <label>{t("Connection token", "连接令牌")}<Input value={token} onChange={e => setToken(e.target.value)} type="password" autoComplete="off" required /></label>
        <div className="duya-settings-actions">
          <Button onClick={closeExternal}>{t("Cancel", "取消")}</Button>
          <Button type="submit">{t("Connect", "连接")}</Button>
        </div>
      </form>
    </SettingsDialog>}
  </SettingsLayout>;
}
