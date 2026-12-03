import "@duya/ui/styles.css";
import React, { Component, Suspense, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import { DuyaSessionClient } from "@duya/client";
import type { AgentUiHost, AgentUiPlugin } from "@duya/ui/extensions";
import { configuration, host, type Connected, type PluginItem, type SandboxView } from "./host";
import { Settings, settingsSections, type SettingsSection } from "./settings";
import type { Theme } from "../shared/ipc-contract";
import { Button, Icon } from "@duya/ui/primitives";
import { SettingsNavigation } from "@duya/ui/settings";
import { ActivityRail, PluginHubItem, PluginHubList, PluginViewport, RailButton, ShellBanner, ShellFrame, resolveShellMode, shellThemeOverrideCss } from "@duya/ui/shell";

const builtins: Record<string, () => Promise<AgentUiPlugin<DuyaSessionClient>>> = {
  "builtin:duya-coding": () => import("@duya/agent-coding/ui").then(m => m.codingUi),
};
const persisted = (key: string, fallback: string) => localStorage.getItem(key) ?? fallback;

class PluginBoundary extends Component<{ children: ReactNode; message: string }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <p role="alert">{this.props.message}</p> : this.props.children; }
}

type View = { id: string; builtin: AgentUiPlugin<DuyaSessionClient> } | { id: string; sandbox: SandboxView };
const isLaunchable = (item: PluginItem) => item.enabled && Boolean(Object.hasOwn(builtins, item.id) || item.view);

function App() {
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
  const [connection, setConnection] = useState<Connected>();
  const [connecting, setConnecting] = useState(true);
  const [request, setRequest] = useState<{ restart: boolean; external?: { address: string; token: string } }>({ restart: false });
  const [plugins, setPlugins] = useState<PluginItem[]>([]);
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
    void host.setTheme(theme)?.catch(() => {});
  }, [resolvedTheme, theme, locale]);
  useEffect(() => {
    let live = true;
    let connected: Connected | undefined;
    setConnection(undefined); setConnecting(true); setError("");
    void host.connect(request.restart, request.external).then(c => {
      if (!live) { c.kernel.close(); return; }
      connected = c; setConnection(c);
    }).catch(e => { if (live) showError(e); }).finally(() => { if (live) setConnecting(false); });
    return () => { live = false; connected?.kernel.close(); };
  }, [request]);
  const config = useMemo(() => connection ? configuration(connection.kernel) : undefined, [connection]);
  useEffect(() => {
    let live = true;
    if (config) void config.plugins().then(r => { if (live) setPlugins(r); }, e => { if (live) showError(e); });
    return () => { live = false; };
  }, [config]);

  const agentHost = useMemo<AgentUiHost<DuyaSessionClient> | undefined>(() => connection ? {
    client: new DuyaSessionClient(connection.kernel), locale, theme: resolvedTheme,
    chooseDirectory: host.chooseDirectory, notify: setNotice,
  } : undefined, [connection, locale, resolvedTheme]);

  const pluginId = plugins.find(item => item.id === route && isLaunchable(item))?.id;
  useEffect(() => {
    let live = true;
    setView(undefined); setFailedView("");
    if (pluginId && config) {
      const loading: Promise<View> = Object.hasOwn(builtins, pluginId)
        ? builtins[pluginId]().then(builtin => ({ id: pluginId, builtin }))
        : config.open(pluginId).then(sandbox => ({ id: pluginId, sandbox }));
      void loading.then(result => { if (live) setView(result); }, () => { if (live) setFailedView(pluginId); });
    }
    return () => { live = false; };
  }, [pluginId, config]);

  function navigate(id: string | null) {
    setSettingsOpen(false);
    setRoute(id);
    if (id) setOpened(ids => ids.includes(id) ? ids : [...ids, id]);
  }
  const toggle = useCallback(async (id: string, enabled: boolean) => {
    if (!config) return;
    setPlugins(await config.toggle(id, enabled));
    if (!enabled) {
      setOpened(ids => ids.filter(openedId => openedId !== id));
      setRoute(current => current === id ? null : current);
    }
  }, [config]);

  // Only bundled views can request host appearance; isolated HTML contributes no host styles.
  const themed = !settingsOpen && !safeUi ? active : undefined;
  const themeOverride = shellThemeOverrideCss(themed?.themeTokens);
  const rail = <ActivityRail label={t("Desktop navigation", "桌面导航")} toolsLabel={t("Plug-ins", "插件")}
    tools={<>
      <RailButton label={t("Plugin Hub", "插件中心")} current={!route} onClick={() => navigate(null)}><Icon name="hub" /></RailButton>
      {opened.map(id => {
        const item = plugins.find(plugin => plugin.id === id && isLaunchable(plugin));
        return item && <RailButton key={id} label={item.name} disabled={!agentHost} current={route === id} onClick={() => navigate(id)}>
          <Icon name={Object.hasOwn(builtins, id) ? "coding" : "plugin"} />
        </RailButton>;
      })}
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
      {!settingsOpen && !pluginId && <PluginHubList title={t("Plugin Hub", "插件中心")}
        empty={!plugins.length && !connecting ? <p>{t("No plug-ins available.", "暂无可用插件。")}</p> : undefined}>
        {plugins.map(item => {
          const launchable = isLaunchable(item);
          return <PluginHubItem key={item.id} title={item.name} label={t(`Open ${item.name}`, `打开 ${item.name}`)}
            description={item.id === "builtin:duya-coding" ? t("Coding workspace and sessions", "代码工作区与会话") : item.description}
            status={!item.enabled ? t("Disabled", "已停用") : !launchable ? t("No desktop view", "未提供桌面视图") : t("Enabled", "已启用")}
            trailingIcon={launchable && <Icon name="forward" />} open={launchable ? () => navigate(item.id) : undefined} disabled={!agentHost} />;
        })}
      </PluginHubList>}
      {settingsOpen && <Settings section={settingsSection} zh={zh}
        safeUi={safeUi} setSafeUi={value=>{localStorage.setItem("duya.safeUi", String(value));setSafeUi(value);}} theme={theme} setTheme={value=>{localStorage.setItem("duya.theme",value);setThemeState(value);}}
        locale={lang} setLocale={value=>{localStorage.setItem("duya.locale",value);setLocaleState(value);}}
        address={connection?.address} connecting={connecting} embedded={connection?.mode === "embedded"} reconnect={restart=>setRequest(previous=>({restart, external: previous.external}))}
        connectExternal={(address, token)=>setRequest({restart:false,external:{address,token}})} useLocal={()=>setRequest({restart:false})}
        plugins={plugins} toggle={toggle} loadModels={config?.models} saveModel={config?.saveModel}
        pluginSettings={active?.SettingsView && agentHost && <div data-duya-plugin={active.id}><active.SettingsView host={agentHost} /></div>} />}
      {pluginId && <PluginViewport id={pluginId} hidden={settingsOpen}>
      {active && agentHost && <PluginBoundary key={active.id} message={t("The plug-in view failed to load.", "插件界面加载失败。")}>
        <Suspense fallback={<p>{t("Loading plug-in…", "正在加载插件…")}</p>}><active.View host={agentHost} /></Suspense>
      </PluginBoundary>}
      {sandbox && agentHost && <iframe title={sandbox.title} sandbox="allow-scripts" srcDoc={`<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:">${sandbox.html}`} />}
      {failedView === pluginId && <ShellBanner role="alert">{t("The plug-in view failed to load.", "插件界面加载失败。")}</ShellBanner>}
      {failedView !== pluginId && (!agentHost || (!active && !sandbox)) &&
        <ShellBanner role="status">{connecting || connection ? t("Loading plug-in…", "正在加载插件…") : t("Kernel offline", "Kernel 未连接")}</ShellBanner>}
      </PluginViewport>}
  </ShellFrame>;
}
const mount = document.getElementById("root");
if (!mount) throw new Error("Desktop root not found");
createRoot(mount).render(<App />);
