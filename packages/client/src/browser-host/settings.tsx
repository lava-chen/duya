import { ModelPicker } from "@duya/ui/agent";
import { Button, Icon, IconButton, Input, Menu, MenuItem, Select, Switch } from "@duya/ui/primitives";
import { SettingsDialog, SettingsGroup, SettingsLayout, SettingsRow, SettingsSection as Section } from "@duya/ui/settings";
import React, { useEffect, useState } from "react";
import type { ModelInput, ModelKeyInput, Models } from "./configuration";
import { ModelProviderIcon } from "./model-provider-icons";
import { modelProviders, ProviderPicker, providerName } from "./model-provider-picker";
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
  palette?: string;
  palettes?: readonly { id: string; title: string }[];
  setPalette?(palette: string): void;
  locale: string; setLocale(locale: string): void;
  address?: string; connecting: boolean; embedded?: boolean; reconnect(restart: boolean): void;
  connectExternal(address: string, token: string): void;
  useLocal(): void;
  openDiagnostics?: () => void;
  loadModels?: () => Promise<Models>; saveModel?: (input: ModelInput) => Promise<Models>;
  testModelApiKey?: (input: ModelKeyInput) => Promise<{ ok: true }>;
  saveModelWithApiKey?: (input: ModelInput & { apiKey: string }) => Promise<Models>;
};

const emptyProfile = { id: "default", modelId: "", accountId: "", baseUrl: "" };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function SettingsChoice<T extends string>({ label, value, options, onChange }: {
  label: string; value: string; options: ReadonlyArray<readonly [T, string]>; onChange(value: T): void;
}) {
  const current = options.find(([id]) => id === value)?.[1] ?? options[0]?.[1];
  return <Menu label={`${label}: ${current}`} placement="bottom-end" triggerClassName="duya-button duya-settings-choice"
    trigger={<>{current}<Icon name="chevronDown" size="sm" /></>}>
    {options.map(([id, name]) => <MenuItem key={id} checked={id === value} onClick={() => onChange(id)}>{name}</MenuItem>)}
  </Menu>;
}

export function Settings(props: SettingsProps) {
  const { zh, loadModels, saveModel } = props;
  const t = (en: string, cn: string) => zh ? cn : en;
  const [models, setModels] = useState<Models>();
  const [catalog, setCatalog] = useState<NonNullable<Models["catalog"]>>([]);
  const [providerStep, setProviderStep] = useState<string>();
  const [customStep, setCustomStep] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [keyVerified, setKeyVerified] = useState(false);
  const [testingKey, setTestingKey] = useState(false);


  const [notice, setNotice] = useState("");
  const [loadError, setLoadError] = useState("");
  const [editError, setEditError] = useState("");
  const [pending, setPending] = useState(false);
  const [defaultError, setDefaultError] = useState("");
  const [selectingDefault, setSelectingDefault] = useState(false);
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

  const browsingProviders = Boolean(editor && !editor.editing);
  useEffect(() => {
    if (!browsingProviders) return;
    let live = true;
    void import("@duya/ai/catalog/builtin").then(({ BUILTIN_MODEL_SPECS }) => {
      if (live) setCatalog(BUILTIN_MODEL_SPECS);
    }).catch(() => { /* Existing ready accounts can still use a manually entered model ID. */ });
    return () => { live = false; };
  }, [browsingProviders]);

  const accounts = models?.accounts ?? [];
  const profiles = models?.profiles ?? [];
  const defaultProfile = profiles.find(profile => profile.id === "default");
  const namedProfiles = profiles.filter(profile => profile.id !== "default" && !profile.legacy && profile.accountId);
  const matchesDefault = namedProfiles.find(profile => defaultProfile && profile.providerId === defaultProfile.providerId
    && profile.accountId === defaultProfile.accountId && profile.modelId === defaultProfile.modelId && profile.baseUrl === defaultProfile.baseUrl);
  const modelCatalog = models?.catalog?.length ? [...new Map([...catalog, ...models.catalog].map(item => [JSON.stringify([item.providerId, item.modelId]), item])).values()] : catalog;
  const providers = modelProviders(accounts, modelCatalog);
  const stepAccounts = providerStep ? accounts.filter(item => item.providerId === providerStep) : accounts;
  const account = accounts.find(a => a.accountId === editor?.profile.accountId);
  const [, title, chineseTitle] = settingsSections.find(([id]) => id === props.section)!;
  const backFromProvider = () => {
    setProviderStep(undefined); setCustomStep(false); setApiKey(""); setEditError(""); setKeyVerified(false);
  };
  const closeEditor = () => { if (!pending && !testingKey) { setEditor(undefined); backFromProvider(); } };
  const closeExternal = () => { setToken(""); setExternalOpen(false); };
  const updateProfile = (value: Partial<typeof emptyProfile>) =>
    setEditor(previous => previous && { ...previous, profile: { ...previous.profile, ...value } });

  const keyProvider = customStep ? "openai-compatible"
    : providerStep && !stepAccounts.length && models?.apiKeyProviders?.includes(providerStep)
      ? providerStep : undefined;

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
            : models && !accounts.length ? props.saveModelWithApiKey
              ? t("Add a provider or custom endpoint.", "添加提供商或自定义地址。")
              : t("Add a provider account in Duya CLI first.", "请先在 Duya CLI 添加 Provider 账户。") : undefined} control={<Button disabled={!models || !saveModel} onClick={() => {
            setNotice(""); setEditError("");
            backFromProvider();
            setEditor({ editing: false, profile: { ...emptyProfile, id: models?.profiles.some(p => p.id === "default") ? "" : "default" } });
          }}>{t("Add model", "添加模型")}</Button>} />
        {models?.profiles.map(item => <SettingsRow key={item.id} title={item.id} description={`${item.providerId} / ${item.modelId}`} control={!item.legacy && <Button aria-label={t(`Edit ${item.id}`, `编辑 ${item.id}`)} onClick={() => {
            setNotice(""); setEditError("");
            backFromProvider();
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
        <SettingsRow title={t("Theme", "主题")} control={<SettingsChoice label={t("Theme", "主题")} value={props.theme}
          options={[[ "system", t("System", "跟随系统") ], ["light", t("Light", "浅色")], ["dark", t("Dark", "深色")]] as const}
          onChange={props.setTheme} />} />
        {Boolean(props.palettes?.length) && props.setPalette && <SettingsRow title={t("Workbench palette", "工作台配色")}
          control={<SettingsChoice label={t("Workbench palette", "工作台配色")} value={props.palette ?? ""}
            options={[["", t("Default", "默认")], ...props.palettes!.map(item => [item.id, item.title] as const)]}
            onChange={props.setPalette} />} />}
        <SettingsRow title={t("Language", "语言")} control={<SettingsChoice label={t("Language", "语言")} value={props.locale}
          options={[[ "system", t("System", "跟随系统") ], ["en", "English"], ["zh", "中文"]] as const}
          onChange={props.setLocale} />} />
        <SettingsRow title={t("Safe UI", "安全界面模式")}
          description={t("Use the default layout and ignore plug-in theme overrides.", "使用默认布局，不应用插件的主题覆写。")}
          control={<Switch aria-label={t("Safe UI", "安全界面模式")} checked={props.safeUi} onChange={event => props.setSafeUi(event.target.checked)} />} />
      </SettingsGroup>
    </Section>}
    {editor && <SettingsDialog title={editor.editing ? t("Edit model profile", "编辑模型配置") : t("Add model", "添加模型")} onClose={closeEditor}
      trailing={<IconButton icon="close" label={t("Close", "关闭")} disabled={pending || testingKey} onClick={closeEditor} />}>
      {!editor.editing && !providerStep && !customStep ? <ProviderPicker providers={providers} catalog={modelCatalog} zh={zh}
        onCustom={props.saveModelWithApiKey ? () => {
          setCustomStep(true);
          updateProfile({ accountId: "", modelId: "", baseUrl: "" });
        } : undefined} onSelect={id => {
        setProviderStep(id);
        updateProfile({ accountId: accounts.find(item => item.providerId === id)?.accountId ?? "", modelId: "", baseUrl: "" });
      }} /> : <>
      {!editor.editing && (providerStep || customStep) && <div className="duya-model-setup-heading">
        <Button disabled={pending || testingKey} onClick={backFromProvider}>{t("Back", "返回")}</Button>
        <ModelProviderIcon providerId={providerStep} />
        <strong>{customStep ? t("Custom configuration", "自定义配置") : providerName(providerStep!)}</strong>
      </div>}
      {keyProvider && props.saveModelWithApiKey ? <form className="duya-settings-fields" onSubmit={async event => {
        event.preventDefault();
        if (!props.saveModelWithApiKey || pending || testingKey || !keyVerified) return;
        setPending(true); setEditError("");
        try {
          setModels(await props.saveModelWithApiKey({
            id: editor.profile.id.trim(), modelId: editor.profile.modelId.trim(),
            baseUrl: customStep ? editor.profile.baseUrl.trim() : undefined,
            accountId: "", providerId: keyProvider, apiKey: apiKey.trim(),
          }));
          setEditor(undefined); backFromProvider(); setNotice(t("Model profile saved.", "模型配置已保存。"));
        } catch (error) {
          setEditError(message(error));
        } finally { setPending(false); }
      }}>
        {customStep && <label>{t("Base URL", "Base URL")}<Input type="url" placeholder="https://example.com/v1" value={editor.profile.baseUrl}
          disabled={pending || testingKey} onChange={event => { setKeyVerified(false); setEditError(""); updateProfile({ baseUrl: event.target.value }); }} required /></label>}
        <label>{t("API key", "API Key")}<Input type="password" autoComplete="off" value={apiKey}
          disabled={pending || testingKey} onChange={event => { setApiKey(event.target.value); setKeyVerified(false); setEditError(""); }} required /></label>
        <div className="duya-settings-actions">
          <Button disabled={pending || testingKey || !apiKey.trim() || (customStep && !editor.profile.baseUrl.trim()) || !props.testModelApiKey}
            onClick={async () => {
              if (!props.testModelApiKey) return;
              setTestingKey(true); setKeyVerified(false); setEditError("");
              try {
                const result = await props.testModelApiKey({ providerId: keyProvider, apiKey: apiKey.trim(), baseUrl: customStep ? editor.profile.baseUrl.trim() : undefined });
                if (result.ok !== true) throw new Error(t("Connection test failed.", "连接测试失败。"));
                setKeyVerified(true);
              } catch (error) { setEditError(message(error)); }
              finally { setTestingKey(false); }
            }}>
            {testingKey ? t("Testing…", "正在测试…") : t("Test connection", "测试连接")}
          </Button>
        </div>
        {keyVerified && <p role="status">{t("Connection verified.", "连接成功。")}</p>}
        <label>{t("Profile ID", "配置 ID")}<Input value={editor.profile.id} onChange={event => updateProfile({ id: event.target.value })} required /></label>
        <label>{t("Model ID", "模型 ID")}<Input list={customStep ? undefined : "duya-model-api-key-catalog"} value={editor.profile.modelId}
          onChange={event => updateProfile({ modelId: event.target.value })} required /></label>
        {!customStep && <datalist id="duya-model-api-key-catalog">{modelCatalog.filter(model => model.providerId === keyProvider)
          .map(model => <option key={model.modelId} value={model.modelId} label={model.displayName} />)}</datalist>}
        {editError && <p role="alert">{editError}</p>}
        <div className="duya-settings-actions">
          <Button onClick={closeEditor} disabled={pending || testingKey}>{t("Cancel", "取消")}</Button>
          <Button type="submit" disabled={pending || testingKey || !keyVerified}>{t("Save profile", "保存配置")}</Button>
        </div>
      </form> : !editor.editing && !stepAccounts.length ? <p role="status">{t("Connect an account for this provider in Duya CLI (/login), then reopen Settings.", "请先在 Duya CLI 使用 /login 连接此提供商的账户，再重新打开设置。")}</p> :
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
        <label>{t("Provider account", "Provider 账户")}<Select value={editor.profile.accountId} disabled={editor.editing && Boolean(editor.profile.baseUrl)} onChange={e => updateProfile({ accountId: e.target.value })} required>
          <option value="">{t("Choose an account", "选择账户")}</option>
          {stepAccounts.map(a => <option key={a.accountId} value={a.accountId}>{a.providerId} · {a.label}</option>)}
        </Select></label>
        <label>{t("Model ID", "模型 ID")}<Input value={editor.profile.modelId} list="duya-settings-model-ids" onChange={e => updateProfile({ modelId: e.target.value })} required /></label>
        <datalist id="duya-settings-model-ids">{modelCatalog.filter(item => item.providerId === account?.providerId).map(item =>
          <option key={item.modelId} value={item.modelId}>{item.displayName}</option>)}</datalist>
        {editor.editing && editor.profile.baseUrl && <label>{t("Base URL", "Base URL")}<Input value={editor.profile.baseUrl} readOnly /></label>}
        {editError && <p role="alert">{editError}</p>}
        <div className="duya-settings-actions">
          <Button onClick={closeEditor} disabled={pending}>{t("Cancel", "取消")}</Button>
          <Button type="submit" disabled={pending || !account || !saveModel}>{t("Save profile", "保存配置")}</Button>
        </div>
      </form>}
      </>}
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
