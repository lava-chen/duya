import type { ModelCatalogPort, ModelInterface, HostCatalogModelEntry, ModelCapability } from "@duya-ai/client-sdk/models";
import { Button, Icon, IconButton, Input, Menu, MenuItem, Select, Switch } from "@duya/ui/primitives";
import { SettingsDialog, SettingsGroup, SettingsLayout, SettingsRow, SettingsSection as Section } from "@duya/ui/settings";
import React, { useEffect, useMemo, useState } from "react";
import { PluginHubEmpty, PluginHubGroup, PluginHubItem, PluginHubList, PluginHubSearch } from "@duya/ui/shell";
import { modelAvailabilityKey, type ModelInput, type ModelKeyInput, type Models } from "./configuration";
import { ModelProviderIcon } from "./model-provider-icons";
import { modelProviders, ProviderPicker, providerName } from "./model-provider-picker";
import type { HostCatalogModel, Theme } from "@duya/ui";

export type SettingsSection = "models" | "kernel" | "appearance" | "plugins" | "guide";

export const settingsSections: ReadonlyArray<readonly [SettingsSection, string, string]> = [
  ["models", "Models", "模型"],
  ["kernel", "Kernel", "Kernel"],
  ["appearance", "Appearance", "外观"],
  ["plugins", "Plug-ins", "插件"],
  ["guide", "Getting started", "新手引导"],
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
  loadModels?: (force?: boolean) => Promise<Models>; saveModel?: (input: ModelInput) => Promise<Models>;
  listModelCapabilities?: ModelCatalogPort["listCapabilities"];
  connectModelProvider?: (input: ModelKeyInput) => Promise<Models>;
  setModelEnabled?: (key: string, enabled: boolean) => Promise<void>;
  onModelsChanged?(): void;
  testModelApiKey?: (input: ModelKeyInput) => Promise<{ ok: true }>;
  saveModelWithApiKey?: (input: ModelInput & { apiKey: string }) => Promise<Models>;
};

const emptyProfile = { id: "", modelId: "", accountId: "", baseUrl: "" };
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
  const { zh, loadModels, saveModel, listModelCapabilities } = props;
  const t = (en: string, cn: string) => zh ? cn : en;
  const [models, setModels] = useState<Models>();
  const [builtinCatalog, setBuiltinCatalog] = useState<NonNullable<Models["catalog"]>>([]);
  const [providerStep, setProviderStep] = useState<string>();
  const [customStep, setCustomStep] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [keyVerified, setKeyVerified] = useState(false);
  const [testingKey, setTestingKey] = useState(false);


  const [notice, setNotice] = useState("");
  const [loadError, setLoadError] = useState("");
  const [editError, setEditError] = useState("");
  const [pending, setPending] = useState(false);
  const [search, setSearch] = useState("");
  const [busyModel, setBusyModel] = useState<string>();
  const [details, setDetails] = useState<HostCatalogModel & { id?: string }>();
  const [externalOpen, setExternalOpen] = useState(false);
  const [endpoint, setEndpoint] = useState("");
  const [token, setToken] = useState("");
  const [editor, setEditor] = useState<{ editing: boolean; profile: typeof emptyProfile }>();
  const [modelSearch, setModelSearch] = useState("");
  const [modelRevision, setModelRevision] = useState(0);

  const [interfaceFilter, setInterfaceFilter] = useState<ModelInterface>("generation");
  const [capabilityState, setCapabilityState] = useState<{ kind: ModelInterface; rows?: readonly HostCatalogModelEntry[]; error?: string }>();
  const [capabilityDetail, setCapabilityDetail] = useState<HostCatalogModelEntry>();
  const browsingCapabilities = Boolean(listModelCapabilities && interfaceFilter !== "generation");
  useEffect(() => {
    if (!listModelCapabilities || !browsingCapabilities || props.section !== "models") return;
    let live = true;
    setCapabilityState(undefined);
    void listModelCapabilities({ interface: interfaceFilter }).then(
      rows => { if (live) setCapabilityState({ kind: interfaceFilter, rows }); },
      error => { if (live) setCapabilityState({ kind: interfaceFilter, error: message(error) }); },
    );
    return () => { live = false; };
  }, [listModelCapabilities, browsingCapabilities, interfaceFilter, props.section, modelRevision]);

  useEffect(() => {
    let live = true;
    setModels(undefined); setLoadError("");
    if (loadModels && props.section === "models") void loadModels().then(
      result => { if (live) setModels(result); },
      error => { if (live) setLoadError(message(error)); },
    );
    return () => { live = false; };
  }, [loadModels, props.section]);

  // Old Kernels keep the proven per-route form; account-only connect needs no new ABI.
  const connectProvider = models?.accountOnlySupported ? props.connectModelProvider : undefined;

  const browsingProviders = Boolean(editor && !editor.editing);
  useEffect(() => {
    if (!browsingProviders) return;
    let live = true;
    void import("@duya/ai/catalog/builtin").then(({ BUILTIN_MODEL_SPECS }) => {
      if (live) setBuiltinCatalog(BUILTIN_MODEL_SPECS.map(({ providerId, modelId, displayName }) => ({ providerId, modelId, displayName })));
    }).catch(() => { /* Existing ready accounts can still use a manually entered model ID. */ });
    return () => { live = false; };
  }, [browsingProviders]);

  const accounts = models?.accounts ?? [];
  const profiles = models?.profiles ?? [];
  const saved = profiles.filter(profile => profile.id !== "default" && !profile.selectionOnly);
  // The runtime inventory is scoped to ready accounts. The Add dialog also needs
  // the unconnected providers and must not publish their models to chat pickers.
  const modelCatalog = useMemo(() => {
    const connected = models?.catalog ?? [];
    const discoveredProviders = new Set(connected.map(model => model.providerId));
    return [...connected, ...builtinCatalog.filter(model => !discoveredProviders.has(model.providerId))];
  }, [models?.catalog, builtinCatalog]);
  const query = search.trim().toLowerCase();
  const fits = (item: Pick<HostCatalogModel, "displayName" | "providerId" | "modelId" | "accountId">) => !query || [item.displayName, item.providerId, item.modelId, item.accountId].some(field => field?.toLowerCase().includes(query));
  const sourceLabel = (item: HostCatalogModel) => item.source === "account" ? t("Listed by the connected account", "来自已连接账号的目录")
    : item.source === "provider" ? t("Provider catalog · account access unverified", "提供商目录 · 未逐项验证账号权限")
      : item.source === "builtin" ? t("Built-in catalog · account access unverified", "内置目录 · 未逐项验证账号权限") : t("Custom model", "自定义模型");
  const isEnabled = (item: HostCatalogModel) => !models?.disabledModels?.includes(modelAvailabilityKey(item)) && (models?.disabledModels !== undefined || item.enabled !== false);
  const switchFor = (item: HostCatalogModel) => {
    const key = modelAvailabilityKey(item);
    const setModelEnabled = props.setModelEnabled;
    return <Switch aria-label={t(`Enable ${item.modelId}`, `启用 ${item.modelId}`)} checked={isEnabled(item)}
      title={!setModelEnabled ? t("This connection does not support changing model availability", "此连接不支持修改模型可用状态") : undefined}
      disabled={!setModelEnabled || busyModel !== undefined} onChange={event => {
        if (!setModelEnabled) return;
        const enabled = event.currentTarget.checked;
        setBusyModel(key); setLoadError("");
        void setModelEnabled(key, enabled).then(() => {
          setModels(current => current && ({ ...current,
            disabledModels: enabled ? (current.disabledModels ?? []).filter(id => id !== key) : [...new Set([...(current.disabledModels ?? []), key])],
            catalog: current.catalog?.map(row => modelAvailabilityKey(row) === key ? { ...row, enabled } : row),
          }));
          props.onModelsChanged?.();
        }).catch(error => setLoadError(message(error))).finally(() => setBusyModel(undefined));
      }} />;
  };
  const connectedEntries = accounts.map(connected => ({
    connected,
    entries: (models?.catalog ?? []).filter(item => item.providerId === connected.providerId &&
      (!item.accountId || item.accountId === connected.accountId)).map(item => ({ ...item, accountId: connected.accountId })),
  }));
  const visibleModels = connectedEntries.flatMap(({ entries }) => entries).filter(fits)
    .sort((a, b) => (a.displayName ?? a.modelId).localeCompare(b.displayName ?? b.modelId));
  const visibleCustomModels = saved.filter(fits);
  const detailProfile = details?.id ? saved.find(item => item.id === details.id) : undefined;
  const providers = modelProviders(accounts, modelCatalog, models?.apiKeyProviders);
  const modelLabel = (profile: (typeof profiles)[number]) =>
    modelCatalog.find(item => item.providerId === profile.providerId && item.modelId === profile.modelId)?.displayName ?? profile.modelId;
  const needle = modelSearch.trim().toLowerCase();
  const visibleProfiles = profiles.filter(profile => profile.id !== "default" && [
    modelLabel(profile), profile.modelId, profile.providerId, profile.id,
    accounts.find(item => item.accountId === profile.accountId)?.label,
  ].some(value => value?.toLowerCase().includes(needle)));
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

  const editProfile = (item: (typeof profiles)[number]) => {
    setNotice(""); setEditError(""); backFromProvider();
    setEditor({ editing: true, profile: { id: item.id, modelId: item.modelId,
      accountId: item.accountId ?? "", baseUrl: item.baseUrl ?? "" } });
  };

  const keyProvider = customStep ? "openai-compatible"
    : providerStep && !stepAccounts.length && models?.apiKeyProviders?.includes(providerStep)
      ? providerStep : undefined;

  const modelCount = visibleModels.length + visibleCustomModels.length;
  const unavailable = !loadModels ? t("Connect to Kernel to manage models.", "连接 Kernel 后可管理模型。")
    : !models && !loadError ? t("Reading connected model catalogs…", "正在读取已连接的模型目录…")
    : query && !modelCount ? t("No matching models.", "没有匹配的模型。") : undefined;

  const capabilityRows = capabilityState?.kind === interfaceFilter ? capabilityState.rows?.filter(fits) : undefined;
  const capabilityLabel = (kind: ModelInterface) => ({
    generation: t("Generation", "生成"), decision: t("Decision", "决策"),
    realtime: t("Realtime", "实时交互"), action: t("Action", "动作预测"),
  })[kind];
  const describe = (spec: ModelCapability) => {
    switch (spec.kind) {
      case "decision": return `${spec.stateKinds.join(" / ")} · ${spec.questionKinds.join(" / ")} · ${t("Questions per call", "单次问题上限")} ${spec.maxQuestions}`;
      case "realtime": return `${spec.audioInputHz / 1000} → ${spec.audioOutputHz / 1000} kHz · ${spec.frameMode} · ${spec.tools ? t("Tools supported", "支持工具") : t("No tools", "不支持工具")}`;
      case "action": return `${spec.observation.join(" / ")} · ${t("Prediction only", "仅预测，不执行键鼠")} · ${t("Steps per chunk", "动作块上限")} ${spec.maxSteps}`;
      case "generation": return spec.protocol;
    }
  };

  const backToModels = <Button className="duya-settings-nav-button duya-settings-back" onClick={() => {
    setDetails(undefined); setCapabilityDetail(undefined);
  }}><Icon name="back" />{t("Back to models", "返回模型列表")}</Button>;
  if (props.section === "models" && capabilityDetail && browsingCapabilities) {
    return <SettingsLayout title={capabilityDetail.displayName ?? capabilityDetail.modelId}>
      {backToModels}
      <Section title={t("Model information", "模型信息")}>
        <SettingsGroup>
          <SettingsRow title={t("Model ID", "模型 ID")} control={<span>{capabilityDetail.modelId}</span>} />
          <SettingsRow title={t("Provider", "提供商")} control={<span>{providerName(capabilityDetail.providerId)}</span>} />
          <SettingsRow title={t("Account access", "账号可用性")} description={capabilityDetail.connections.some(connection => connection.enabled)
            ? t("Matching account configured; model access and session permission are unverified.", "已配置匹配账号，尚未验证模型访问或会话调用权限。")
            : t("No enabled matching connection. This entry is for discovery only.", "没有已启用的匹配连接，这条仅是目录信息。")} />
        </SettingsGroup>
      </Section>
      <Section title={capabilityLabel(interfaceFilter)}>
        <SettingsGroup>{capabilityDetail.interfaces.filter(spec => spec.kind === interfaceFilter).map(spec =>
          <SettingsRow key={spec.id} title={spec.protocol} description={describe(spec)} />)}</SettingsGroup>
      </Section>
    </SettingsLayout>;
  }
  return <>
    {props.section === "models" && details && <SettingsLayout title={details.displayName ?? details.modelId}>
      {backToModels}
      <Section title={t("Model information", "模型信息")}>
        <SettingsGroup>
          <SettingsRow title={t("Model ID", "模型 ID")} control={<span>{details.modelId}</span>} />
          <SettingsRow title={t("Provider", "提供商")} control={<span>{providerName(details.providerId)}</span>} />
          <SettingsRow title={t("Catalog source", "目录来源")} description={sourceLabel(details)} />
          <SettingsRow title={t("Tools", "工具调用")} control={<span>{details.supportsTools === undefined ? t("Unknown", "未知")
            : details.supportsTools ? t("Supported", "支持") : t("Not supported", "不支持")}</span>} />
          {details.reasoningEfforts?.length ? <SettingsRow title={t("Reasoning effort", "思考程度")}
            description={details.reasoningEfforts.join(", ")} /> : null}
          {details.accountId && <SettingsRow title={t("Account", "账号")}
            control={<span>{accounts.find(account => account.accountId === details.accountId)?.label ?? details.accountId}</span>} />}
        </SettingsGroup>
      </Section>
      <Section title={t("Model controls", "模型管理")}>
        <SettingsGroup>
          <SettingsRow title={t("Show in model pickers", "在模型选择器中显示")} control={switchFor(details)} />
          {detailProfile && !detailProfile.legacy && <SettingsRow title={t("Configuration", "配置")}
            control={<Button onClick={() => { setDetails(undefined); editProfile(detailProfile); }}>{t("Edit", "编辑")}</Button>} />}
        </SettingsGroup>
        {loadError && <p role="alert">{loadError}</p>}
      </Section>
    </SettingsLayout>}
    {props.section === "models" && !details && <PluginHubList title={t(title, chineseTitle)} toolbar={<>
      <PluginHubSearch label={t("Search models", "搜索模型")} value={search} onChange={setSearch} />
      <IconButton icon="refresh" label={t("Refresh models", "刷新模型")} disabled={!loadModels && !browsingCapabilities}
        onClick={() => { if (browsingCapabilities) { setModelRevision(value => value + 1); return; } if (loadModels) void loadModels(true).then(result => { setModels(result); setLoadError(""); props.onModelsChanged?.(); }, error => setLoadError(message(error))); }} />
      {!browsingCapabilities && <Button className="duya-hub-primary" data-contextual-tour-target="models-add-button" disabled={!models || !saveModel} onClick={() => {
        setNotice(""); setEditError(""); backFromProvider(); setEditor({ editing: false, profile: { ...emptyProfile } });
      }}>{t("Add model", "加入模型")}</Button>}
    </>} filters={listModelCapabilities && <div className="duya-hub-filter-group" role="group" aria-label={t("Model type", "模型类型")}>
      {(["generation", "decision", "realtime", "action"] as const).map(kind => <Button key={kind}
        className="duya-hub-chip" aria-pressed={interfaceFilter === kind} onClick={() => {
          setInterfaceFilter(kind); setCapabilityDetail(undefined);
        }}>{capabilityLabel(kind)}</Button>)}
    </div>}>
      {browsingCapabilities ? <>
        {capabilityState?.kind !== interfaceFilter && <p role="status" className="duya-hub-empty">{t("Reading capability catalog…", "正在读取能力目录…")}</p>}
        {capabilityState?.error && capabilityState.kind === interfaceFilter && <p role="alert">{capabilityState.error}</p>}
        {capabilityRows?.length === 0 && <p role="status" className="duya-hub-empty">{t("No matching models.", "没有匹配的模型。")}</p>}
        {!!capabilityRows?.length && <PluginHubGroup title={t("Catalog entries", "目录模型")} count={capabilityRows.length}>
          {capabilityRows.map(row => <PluginHubItem key={JSON.stringify([row.providerId, row.modelId])}
            title={row.displayName ?? row.modelId} label={row.displayName ?? row.modelId}
            description={providerName(row.providerId)}
            status={row.connections.some(connection => connection.enabled) ? undefined : t("Catalog only", "仅目录")}
            mark={<ModelProviderIcon providerId={row.providerId} />} onDetails={() => setCapabilityDetail(row)} />)}
        </PluginHubGroup>}
      </> : <>
      {modelCount > 0 && <PluginHubGroup title={t("Available models", "可用模型")} count={modelCount}>
        {[...visibleModels, ...visibleCustomModels].map((item) => {
          const name = !("id" in item) ? item.displayName ?? item.modelId : item.modelId;
          return <PluginHubItem key={"id" in item ? `profile:${item.id}` : modelAvailabilityKey(item)} title={name}
            mark={<ModelProviderIcon providerId={item.providerId} />} label={name}
            onDetails={() => setDetails(item)} actions={[undefined, undefined, switchFor(item)]} />;
        })}
      </PluginHubGroup>}
      {unavailable && <p className="duya-hub-empty" role="status">{unavailable}</p>}
      {models && !query && !accounts.length && !saved.length && !loadError &&
        <PluginHubEmpty title={t("No models yet", "还没有模型")}
          description={t("Connect a provider to populate this list.", "连接提供商后，模型会自动出现在这里。")} />}
      {!query && connectedEntries.filter(({ entries }) => !entries.length).map(({ connected }) =>
        <p className="duya-hub-empty" key={connected.accountId}>
          {t("Model catalog not available", "未取得模型目录")} · {connected.label}
        </p>)}
      {loadError && <p role="alert">{loadError}</p>}
      {notice && <p role="status">{notice}</p>}
      </>}
    </PluginHubList>}
    {props.section !== "models" && <SettingsLayout title={t(title, chineseTitle)}>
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
          control={<Button data-contextual-tour-target="kernel-diagnostics" disabled={!props.openDiagnostics} onClick={props.openDiagnostics}>{t("Open diagnostics", "打开诊断")}</Button>} />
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
    </SettingsLayout>}
    {editor && <SettingsDialog density="compact"
      title={editor.editing ? t("Edit model profile", "编辑模型配置")
        : customStep ? t("Custom configuration", "自定义配置")
        : providerStep ? providerName(providerStep) : t("Add model", "添加模型")}
      onClose={closeEditor} closeDisabled={pending || testingKey}
      leading={!editor.editing && (providerStep || customStep) ? <IconButton icon="back" label={t("Back to providers", "返回提供商")}
        disabled={pending || testingKey} onClick={backFromProvider} /> : undefined}
      trailing={<IconButton icon="close" label={t("Close", "关闭")} disabled={pending || testingKey} onClick={closeEditor} />}>
      {!editor.editing && !providerStep && !customStep ? <ProviderPicker providers={providers} catalog={modelCatalog} zh={zh}
        onCustom={props.saveModelWithApiKey ? () => {
          setCustomStep(true);
          updateProfile({ accountId: "", modelId: "", baseUrl: "" });
        } : undefined} onSelect={id => {
        setProviderStep(id);
        const candidate = accounts.find(item => item.providerId === id);
        updateProfile({ accountId: candidate?.accountId ?? "", modelId: "", baseUrl: candidate?.baseUrl ?? "" });
      }} /> : <>
      {keyProvider && (connectProvider || props.saveModelWithApiKey) ? <form className="duya-settings-fields" onSubmit={async event => {
        event.preventDefault();
        if ((!connectProvider && !props.saveModelWithApiKey) || pending || testingKey || !keyVerified) return;
        setPending(true); setEditError("");
        try {
          const connection = { baseUrl: customStep ? editor.profile.baseUrl.trim() : undefined,
            providerId: keyProvider, apiKey: apiKey.trim() };
          setModels(await (connectProvider ? connectProvider(connection) : props.saveModelWithApiKey!({
            ...connection, id: editor.profile.id.trim(), modelId: editor.profile.modelId.trim(), accountId: "",
          })));
          props.onModelsChanged?.();
          setEditor(undefined); backFromProvider(); setNotice(t("Provider connected.", "已连接提供商。"));
        } catch (error) {
          setEditError(message(error));
        } finally { setPending(false); }
      }}>
        {customStep && <label>{t("Base URL", "Base URL")}<Input type="url" autoFocus placeholder="https://example.com/v1" value={editor.profile.baseUrl}
          disabled={pending || testingKey} onChange={event => { setKeyVerified(false); setEditError(""); updateProfile({ baseUrl: event.target.value }); }} required /></label>}
        <label>{t("API key", "API Key")}<Input type="password" autoFocus={!customStep} autoComplete="off" value={apiKey}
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
        {keyVerified && <p className="duya-settings-description" role="status">{t("Connection verified.", "连接成功。")}</p>}
        {!connectProvider && <>{props.connectModelProvider && <p>{t("Update the local Kernel to connect an account without specifying a model.", "更新本地 Kernel 后，可直接连接账号，无需填写模型。")}</p>}<label>{t("Profile ID", "配置 ID")}<Input value={editor.profile.id} onChange={event => updateProfile({ id: event.target.value })} required /></label>
        <label>{t("Model ID", "模型 ID")}<Input list={customStep ? undefined : "duya-model-api-key-catalog"} value={editor.profile.modelId}
          onChange={event => updateProfile({ modelId: event.target.value })} required /></label>
        {!customStep && <datalist id="duya-model-api-key-catalog">{modelCatalog.filter(model => model.providerId === keyProvider)
          .map(model => <option key={model.modelId} value={model.modelId} label={model.displayName} />)}</datalist>}</>}
        {editError && <p role="alert">{editError}</p>}
        <div className="duya-settings-actions">
          <Button tone="quiet" onClick={closeEditor} disabled={pending || testingKey}>{t("Cancel", "取消")}</Button>
          <Button tone="primary" type="submit" disabled={pending || testingKey || !keyVerified}>{connectProvider ? t("Connect provider", "连接提供商") : t("Save profile", "保存配置")}</Button>
        </div>
      </form> : !editor.editing && !stepAccounts.length ? <p className="duya-settings-description" role="status">{t("Connect an account for this provider in Duya CLI (/login), then reopen Settings.", "请先在 Duya CLI 使用 /login 连接此提供商的账户，再重新打开设置。")}</p> :
      <form className="duya-settings-fields" onSubmit={async event => {
        event.preventDefault();
        if (!account || !saveModel || pending) return;
        setPending(true); setEditError("");
        try {
          setModels(await saveModel({ ...editor.profile, providerId: account.providerId }));
          props.onModelsChanged?.();
          setEditor(undefined); setNotice(t("Model profile saved.", "模型配置已保存。"));
        } catch (error) { setEditError(message(error)); } finally { setPending(false); }
      }}>
        <label>{t("Profile ID", "配置 ID")}<Input autoFocus={!editor.editing} value={editor.profile.id} onChange={e => updateProfile({ id: e.target.value })} readOnly={editor.editing} required /></label>
        <label>{t("Provider account", "Provider 账户")}<Select value={editor.profile.accountId} disabled={editor.editing && Boolean(editor.profile.baseUrl)} onChange={e => updateProfile({ accountId: e.target.value, baseUrl: accounts.find(item => item.accountId === e.target.value)?.baseUrl ?? "" })} required>
          <option value="">{t("Choose an account", "选择账户")}</option>
          {stepAccounts.map(a => <option key={a.accountId} value={a.accountId}>{a.providerId} · {a.label}</option>)}
        </Select></label>
        <label>{t("Model ID", "模型 ID")}<Input value={editor.profile.modelId} list="duya-settings-model-ids" onChange={e => updateProfile({ modelId: e.target.value })} required /></label>
        <datalist id="duya-settings-model-ids">{modelCatalog.filter(item => item.providerId === account?.providerId).map(item =>
          <option key={item.modelId} value={item.modelId}>{item.displayName}</option>)}</datalist>
        {editor.profile.baseUrl && <label>{t("Base URL", "Base URL")}<Input value={editor.profile.baseUrl} readOnly /></label>}
        {editError && <p role="alert">{editError}</p>}
        <div className="duya-settings-actions">
          <Button tone="quiet" onClick={closeEditor} disabled={pending}>{t("Cancel", "取消")}</Button>
          <Button tone="primary" type="submit" disabled={pending || !account || !saveModel}>{t("Save profile", "保存配置")}</Button>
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
  </>;
}
