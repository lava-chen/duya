import "@duya/ui/styles.css";
import React, { Component, Suspense, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { AgentUiPlugin, HostBridge, HostContext, Theme } from "@duya/ui";
import { configuration, type Connected, type PluginItem, type SandboxView } from "./configuration";
import { Settings, settingsSections, type SettingsSection } from "./settings";
import { SandboxPluginFrame, type SandboxSessionAdapter } from "./sandbox/frame";
import { createSessionHost } from "./session-host";
import { RawSessionView } from "./raw-session-view";
import { DuyaSessionClient, UiSessionHub } from "../core/index.js";
import type { PluginManifest } from "@duya/plugin";
import { Button, Icon } from "@duya/ui/primitives";
import { SettingsNavigation } from "@duya/ui/settings";
import { ActivityRail, PluginHubItem, PluginHubList, PluginViewport, RailButton, ShellBanner, ShellFrame, resolveShellMode, shellThemeOverrideCss } from "@duya/ui/shell";

type ConnectionRequest = { restart: boolean; external?: { address: string; token: string } };
export type ConnectHost = (request: ConnectionRequest) => Promise<(Connected & { canCreateLocalSessions?: boolean }) | undefined>;
export interface BundledUiPlugin {
  manifest: Pick<PluginManifest, "id" | "name" | "description">;
  load: () => Promise<AgentUiPlugin>;
  icon?: React.ComponentProps<typeof Icon>["name"];
}

const persisted = (key: string, fallback: string) => localStorage.getItem(key) ?? fallback;

class PluginBoundary extends Component<{ children: ReactNode; message: string }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <p role="alert">{this.props.message}</p> : this.props.children; }
}

type View = { id: string; builtin: AgentUiPlugin } | { id: string; sandbox: SandboxView };
const rawRoute = "host:sessions";
const isLaunchable = (item: PluginItem) => item.enabled && Boolean(item.view);
const noSandboxSessions: Readonly<Record<string, SandboxSessionAdapter>> = {};
const noBundledPlugins: readonly BundledUiPlugin[] = [];

export function ProductHost({ connect, bridge, bundledPlugins = noBundledPlugins, sandboxSessions = noSandboxSessions, target }: {
  connect: ConnectHost; bridge: HostBridge; bundledPlugins?: readonly BundledUiPlugin[];
  sandboxSessions?: Readonly<Record<string, SandboxSessionAdapter>>; target: "desktop" | "web";
}) {
  const builtins = useMemo(() => new Map(bundledPlugins.map(plugin => [plugin.manifest.id, plugin])), [bundledPlugins]);
  const [bundledDisabled, setBundledDisabled] = useState<string[]>([]);
  const [route, setRoute] = useState<string | null>(null);
  const [opened, setOpened] = useState<string[]>([]);
  const [safeUi, setSafeUi] = useState(() => persisted("duya.safeUi", "false") === "true");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("models");
  const [view, setView] = useState<View>();
  const [failedView, setFailedView] = useState("");
  const active = view && view.id === route && "builtin" in view ? view.builtin : undefined;
  const sandbox = view && view.id === route && "sandbox" in view ? view.sandbox : undefined;
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [connection, setConnection] = useState<Awaited<ReturnType<ConnectHost>>>();
  const [connecting, setConnecting] = useState(true);
  const [request, setRequest] = useState<ConnectionRequest>({ restart: false });
  const [discovered, setDiscovered] = useState<PluginItem[]>([]);
  const plugins: PluginItem[] = [
    ...bundledPlugins.map(({ manifest }) => ({
      id: manifest.id, name: manifest.name ?? manifest.id, description: manifest.description,
      enabled: !bundledDisabled.includes(manifest.id),
      builtin: true, view: true,
    })),
    ...discovered.filter(plugin => !builtins.has(plugin.id) && plugin.id !== rawRoute),
  ];
  const [theme, setThemeState] = useState<Theme>(() => persisted("duya.theme", "system") as Theme);
  const [systemDark, setSystemDark] = useState(() => matchMedia("(prefers-color-scheme: dark)").matches);
  const [lang, setLocaleState] = useState(() => persisted("duya.locale", "system"));
  const locale = lang === "system" ? navigator.language : lang;
  const zh = locale.toLowerCase().startsWith("zh");
  const t = (en: string, cn: string) => zh ? cn : en;
  const resolvedTheme = theme === "system" ? systemDark ? "dark" : "light" : theme;
  const showError = (e: unknown) => setError(e instanceof Error ? e.message : String(e));

  useEffect(() => {
    const m = matchMedia("(prefers-color-scheme: dark)");
    const change = () => setSystemDark(m.matches); m.addEventListener("change", change);
    return () => m.removeEventListener("change", change);
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = resolvedTheme;
    document.documentElement.lang = locale;
    void bridge.setTheme?.(theme)?.catch(() => {});
  }, [bridge, resolvedTheme, theme, locale]);
  useEffect(() => {
    let live = true;
    let connected: Connected | undefined;
    setConnection(undefined); setConnecting(true); setError("");
    void connect(request).then(c => {
      if (!c) return;
      if (!live) { c.kernel.close(); return; }
      connected = c; setConnection(c);
    }).catch(e => { if (live) showError(e); }).finally(() => { if (live) setConnecting(false); });
    return () => { live = false; connected?.kernel.close(); };
  }, [connect, request]);
  const config = useMemo(() => connection ? configuration(connection.kernel, target) : undefined, [connection, target]);
  useEffect(() => {
    let live = true;
    if (config) {
      void Promise.all([config.plugins(), config.bundledDisabled()]).then(([discovered, disabled]) => {
        if (!live) return;
        setDiscovered(discovered);
        setBundledDisabled(disabled);
      }, e => { if (live) showError(e); });
    }
    return () => { live = false; };
  }, [config]);

  const sessionHost = useMemo(() => connection && createSessionHost(connection.kernel), [connection]);
  const viewingRaw = !settingsOpen && route === rawRoute;
  const rawHub = useMemo(() => connection && viewingRaw && new UiSessionHub({
    client: new DuyaSessionClient(connection.kernel),
  }), [connection, viewingRaw]);
  const agentHost = useMemo<HostContext | undefined>(() => connection && sessionHost ? {
    sessions: sessionHost, locale, theme: resolvedTheme, bridge,
    canCreateLocalSessions: connection.canCreateLocalSessions ?? false,
    notify: setNotice,
  } : undefined, [connection, sessionHost, locale, resolvedTheme, bridge]);

  const pluginId = plugins.find(item => item.id === route && isLaunchable(item))?.id;
  useEffect(() => {
    let live = true;
    setView(undefined); setFailedView("");
    if (pluginId && config) {
      const load = builtins.get(pluginId)?.load;
      const loading: Promise<View> = load
        ? load().then(builtin => ({ id: pluginId, builtin }))
        : config.open(pluginId).then(sandbox => ({ id: pluginId, sandbox }));
      void loading.then(result => { if (live) setView(result); }, () => { if (live) setFailedView(pluginId); });
    }
    return () => { live = false; };
  }, [pluginId, config, builtins]);

  function navigate(id: string | null) {
    setSettingsOpen(false);
    setRoute(id);
    if (id && id !== rawRoute) setOpened(ids => ids.includes(id) ? ids : [...ids, id]);
  }
  const toggle = useCallback(async (id: string, enabled: boolean) => {
    if (!config) return;
    const bundled = builtins.has(id);
    setDiscovered(await config.toggle(id, enabled, bundled));
    if (bundled) setBundledDisabled(await config.bundledDisabled());
    if (!enabled) {
      setOpened(ids => ids.filter(openedId => openedId !== id));
      setRoute(current => current === id ? null : current);
    }
  }, [config, builtins]);

  // Only bundled views can request host appearance; isolated HTML contributes no host styles.
  const themed = !settingsOpen && !safeUi ? active : undefined;
  const themeOverride = shellThemeOverrideCss(themed?.themeTokens);
  const shortcuts = plugins.filter(item => isLaunchable(item) && (item.builtin || opened.includes(item.id)));
  const rail = <ActivityRail label={t("Workbench navigation", "工作台导航")} toolsLabel={t("Plug-ins", "插件")}
    tools={<>
      <RailButton label={t("Plugin Hub", "插件中心")} current={!route} onClick={() => navigate(null)}><Icon name="hub" /></RailButton>
      {shortcuts.map(item => <RailButton key={item.id} label={item.name} disabled={!agentHost} current={route === item.id} onClick={() => navigate(item.id)}>
        <Icon name={builtins.get(item.id)?.icon ?? "plugin"} />
      </RailButton>)}
    </>}
    footer={<RailButton label={t("Settings", "设置")} onClick={() => setSettingsOpen(true)}><Icon name="settings" /></RailButton>}>
    {settingsOpen && <SettingsNavigation<SettingsSection>
      label={t("Settings categories", "设置分类")} active={settingsSection} onSelect={setSettingsSection}
      backLabel={t("Back", "返回")} onBack={() => setSettingsOpen(false)}
      searchLabel={t("Search settings", "搜索设置")} emptyLabel={t("No matching settings", "未找到匹配的设置")}
      items={settingsSections.map(([id, en, cn]) => ({ id, label: t(en, cn), icon: <Icon name={id === "plugins" ? "plugin" : id} /> }))} />}
  </ActivityRail>;

  return <ShellFrame theme={resolvedTheme} activePlugin={pluginId} settings={settingsOpen} rail={rail}
    mode={resolveShellMode(themed?.shellMode)} escape={{ label: t("Return to Plugin Hub", "返回插件中心"), onClick: () => navigate(null) }}>
      {themeOverride && createPortal(<style id="duya-desktop-override">{themeOverride}</style>, document.head)}
      {error && <ShellBanner role="alert">{error}</ShellBanner>}
      {notice && <ShellBanner role="status">{notice} <Button onClick={() => setNotice("")}>{t("Dismiss", "关闭")}</Button></ShellBanner>}
      {!settingsOpen && !pluginId && route !== rawRoute && <PluginHubList title={t("Plugin Hub", "插件中心")}
        empty={!connecting && !connection
          ? <Button onClick={() => { setSettingsSection("kernel"); setSettingsOpen(true); }}>{t("Connect to Kernel", "连接 Kernel")}</Button>
          : !plugins.length && !connecting ? <p>{t("No plug-ins available.", "暂无可用插件。")}</p> : undefined}>
        {plugins.map(item => {
          const launchable = isLaunchable(item);
          return <PluginHubItem key={item.id} title={item.name} label={t(`Open ${item.name}`, `打开 ${item.name}`)}
            description={item.description}
            status={!item.enabled ? t("Disabled", "已停用") : !launchable ? t("No view", "未提供视图") : t("Enabled", "已启用")}
            trailingIcon={launchable && <Icon name="forward" />} open={launchable ? () => navigate(item.id) : undefined} disabled={!agentHost} />;
        })}
      </PluginHubList>}
      {!settingsOpen && route === rawRoute && <>
        <ShellBanner role="status">
          {t("Kernel diagnostics", "Kernel 诊断")}{" "}
          <Button onClick={() => { setRoute(null); setSettingsSection("kernel"); setSettingsOpen(true); }}>{t("Back to Kernel settings", "返回 Kernel 设置")}</Button>
        </ShellBanner>
        {rawHub && <RawSessionView hub={rawHub} zh={zh} />}
      </>}
      {settingsOpen && <Settings section={settingsSection} zh={zh}
        safeUi={safeUi} setSafeUi={value=>{localStorage.setItem("duya.safeUi", String(value));setSafeUi(value);}} theme={theme} setTheme={value=>{localStorage.setItem("duya.theme",value);setThemeState(value);}}
        locale={lang} setLocale={value=>{localStorage.setItem("duya.locale",value);setLocaleState(value);}}
        address={connection?.address} connecting={connecting} embedded={connection?.mode === "embedded"} reconnect={restart=>setRequest(previous=>({restart, external: previous.external}))}
        connectExternal={(address, token)=>setRequest({restart:false,external:{address,token}})} useLocal={()=>setRequest({restart:false})}
        openDiagnostics={connection ? () => navigate(rawRoute) : undefined}
        plugins={plugins} toggle={toggle} loadModels={config?.models} saveModel={config?.saveModel}
        pluginSettings={active?.SettingsView && agentHost && <div data-duya-plugin={active.id}><PluginBoundary key={active.id} message={t("The plug-in settings failed to load.", "插件设置加载失败。")}><Suspense fallback={null}><active.SettingsView host={agentHost} /></Suspense></PluginBoundary></div>} />}
      {pluginId && <PluginViewport id={pluginId} hidden={settingsOpen}>
      {agentHost && <PluginBoundary key={pluginId} message={t("The plug-in view failed to load.", "插件界面加载失败。")}>
        <Suspense fallback={<p>{t("Loading plug-in…", "正在加载插件…")}</p>}>{active ? <active.View host={agentHost} /> : sandbox && connection && <SandboxPluginFrame view={sandbox} kernel={connection.kernel}
          endpoint={connection.address} adapter={Object.hasOwn(sandboxSessions, pluginId) ? sandboxSessions[pluginId] : undefined} />}</Suspense>
      </PluginBoundary>}
      {failedView === pluginId && <ShellBanner role="alert">{t("The plug-in view failed to load.", "插件界面加载失败。")}</ShellBanner>}
      {failedView !== pluginId && (!agentHost || (!active && !sandbox)) &&
        <ShellBanner role="status">{connecting || connection ? t("Loading plug-in…", "正在加载插件…") : t("Kernel offline", "Kernel 未连接")}</ShellBanner>}
      </PluginViewport>}
  </ShellFrame>;
}
