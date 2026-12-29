import { LocalHarnessManager, type LocalHarnessPort as LocalHarnessManagerPort } from "./local-harness-manager";
import { HarnessMemorySettings } from "./harness-memory-settings";
import type { RemoteMcpPort } from "./mcp-connection-port";
import "@duya/ui/styles.css";
import React, { Component, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AppMenu } from "./app-menu";
import { createPortal } from "react-dom";
import type { AgentUiPlugin, HostBridge, HostContext, HostPluginSettingsPort, HostSidebarNavigation, Theme } from "@duya/ui";
import { configuration, pluginIconSrc, type Connected, type LocalHarnessPort as ConfigurationLocalHarnessPort, type LocalModelCatalog, type PluginItem, type PluginSkill, type SandboxView } from "./configuration";
import { GenericHarnessWorkbench } from "./generic-harness-workbench";
import { PluginHub, type SkillReference, isLaunchablePlugin as isLaunchable } from "./plugin-hub";
import { resolveWorkbenchExtensions, useWorkbenchExtensions } from "./workbench-extensions";
import { workspaceSkillInventory } from "./workspace-skills";
import { Settings, settingsSections, type SettingsSection } from "./settings";
import type { InstalledAppPort } from "./sandbox/installed-app-port";

type ProductLocalHarnessPort = ConfigurationLocalHarnessPort & LocalHarnessManagerPort;
import { SandboxPluginFrame, type SandboxSessionAdapter } from "./sandbox/frame";
import { createSessionHost } from "./session-host";
import { RawSessionView } from "./raw-session-view";
import { ContextualTourOverlay } from "./setup-guide/ContextualTourOverlay";
import {
  contextualTourSelector,
  decideStartupContextualTour,
  getContextualTour,
  requestContextualTourWhenReady,
  type ContextualTourId,
} from "./setup-guide/contextual-tours";
import { SetupGuideModal } from "./setup-guide/SetupGuideModal";
import { SetupGuideSettingsView } from "./setup-guide/SetupGuideSettingsView";
import { SetupGuideSidebarEntry } from "./setup-guide/SetupGuideSidebarEntry";
import type { SetupGuideActions } from "./setup-guide/SetupGuideChecklist";
import type { SetupGuideInteractionId, SetupGuideStepId } from "./setup-guide/setup-guide-steps";
import {
  markContextualTourSeen,
  readSetupGuideState,
  recordSetupGuideInteraction,
  writeSetupGuideState,
  type SetupGuidePersistedState,
} from "./setup-guide/setup-guide-storage";
import { useSetupGuideProgress } from "./setup-guide/use-setup-guide-progress";
import { DuyaSessionClient, UiSessionHub } from "../core/index.js";
import { resolveContractBindings, type ContractBindingPlan, type MarketplacePort, type PluginManifest } from "@duya/plugin";
import { Button, Icon, IconButton } from "@duya/ui/primitives";
import { SettingsGroup, SettingsNavigation, SettingsRow, SettingsSection as SettingsDetailSection } from "@duya/ui/settings";
import { ActivityRail, HarnessSwitcher, PluginViewport, ShellBanner, ShellFrame, WorkbenchTitleBar, shellThemeOverrideCss } from "@duya/ui/shell";

type ConnectionRequest = { restart: boolean; external?: { address: string; token: string } };
export type ConnectHost = (request: ConnectionRequest) => Promise<(Connected & { canCreateLocalSessions?: boolean; canManageLocalPlugins?: boolean; canManageLocalConnectors?: boolean; contractPlan?: ContractBindingPlan }) | undefined>;
export interface BundledUiPlugin {
  manifest: Pick<PluginManifest, "id" | "name" | "description"> & { version?: string } & { contributes?: { ui?: { icon?: string; settingsOnly?: true } }; agent?: { harnessName: string } };
  readonly contractManifest?: PluginManifest;
  load: () => Promise<AgentUiPlugin>;
  assets?: Readonly<Record<string, string>>;
}

const persisted = (key: string, fallback: string) => localStorage.getItem(key) ?? fallback;

class PluginBoundary extends Component<{ children: ReactNode; message: string }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <p role="alert">{this.props.message}</p> : this.props.children; }
}

type Visit = { id: string | null; sessionId?: string };
type View = { id: string; builtin: AgentUiPlugin } | { id: string; sandbox: SandboxView } | { id: string; genericHarness: PluginItem };
const rawRoute = "host:sessions";
const lastHarnessPreference = "duya.lastHarness";
const isWorkbenchHarness = (item: PluginItem) => Boolean(item.harness) && isLaunchable(item);
const noSandboxSessions: Readonly<Record<string, SandboxSessionAdapter>> = {};
const noBundledPlugins: readonly BundledUiPlugin[] = [];

function DeclaredPluginAccess({ manifest, zh }: { manifest?: PluginManifest; zh: boolean }) {
  const required = manifest?.agent?.requires;
  return required && (required.resources?.length || required.models?.length) ? <SettingsDetailSection
      title={zh ? "声明的权限" : "Declared access"}>
      <SettingsGroup>
        {required.models?.length ? <SettingsRow title={zh ? "模型配置" : "Model profiles"} control={<span className="duya-settings-value">{required.models.join(", ")}</span>} /> : null}
        {required.resources?.map(resource => <SettingsRow key={resource.resource} title={resource.resource}
          description={resource.reason} control={<span className="duya-settings-value">{resource.actions.join(", ")}</span>} />)}
      </SettingsGroup>
    </SettingsDetailSection> : null;
}

function SelectedPluginSettings({ bundled, host, zh, settingsFor, providers, openProvider }: {
  bundled: BundledUiPlugin; host: HostContext; zh: boolean; settingsFor?: (id: string) => HostPluginSettingsPort;
  providers: readonly PluginManifest[]; openProvider: (id: string) => void;
}) {
  const settings = useMemo(() => settingsFor?.(bundled.manifest.id), [settingsFor, bundled.manifest.id]);
  const [view, setView] = useState<{ plugin?: AgentUiPlugin; failed?: true }>();
  const load = bundled.load;
  useEffect(() => {
    let live = true;
    void load().then(plugin => {
      if (live) setView(plugin.id === bundled.manifest.id ? { plugin } : { failed: true });
    }, () => { if (live) setView({ failed: true }); });
    return () => { live = false; };
  }, [load, bundled.manifest.id]);
  const label = zh ? "插件设置加载失败。" : "The plug-in settings failed to load.";
  return <>
    {view?.failed && <p role="alert">{label}</p>}
    {view?.plugin?.SettingsView && <div className="duya-settings-contributed" data-duya-plugin={bundled.manifest.id}>
      <PluginBoundary key={bundled.manifest.id} message={label}>
        <Suspense fallback={null}><view.plugin.SettingsView host={{ ...host, sidebar: undefined, pluginSettings: settings }} /></Suspense>
      </PluginBoundary>
    </div>}
    {settings && bundled.contractManifest && <HarnessMemorySettings manifest={bundled.contractManifest}
      providers={providers} openProvider={openProvider} settings={settings} locale={host.locale} chooseDirectory={host.bridge.chooseDirectory} service={host.pluginService} />}
  </>;
}

type LocalSkillManager = {
  list(): Promise<{ personal: Array<{ id: string; name: string; description: string }>; disabled: string[]; managedPlugins: string[] }>;
  read(id: string): Promise<string>;
  open(id: string, reveal?: boolean): Promise<void>;
  setEnabled(id: string, enabled: boolean): Promise<void>;
  uninstallPersonal?(id: string): Promise<void>;
};

export function ProductHost({ connect, bridge, modelCatalog, skillManager, remoteMcp, localHarnesses, bundledPlugins = noBundledPlugins, sandboxSessions = noSandboxSessions, installedApps, marketplace, marketplaceSkillMounts, protectedSession, pluginService, target }: {  connect: ConnectHost; bridge: HostBridge; remoteMcp?: RemoteMcpPort; skillManager?: LocalSkillManager; modelCatalog?: LocalModelCatalog; bundledPlugins?: readonly BundledUiPlugin[];
  installedApps?: InstalledAppPort;
  sandboxSessions?: Readonly<Record<string, SandboxSessionAdapter>>; marketplace?: MarketplacePort; localHarnesses?: ProductLocalHarnessPort;
  marketplaceSkillMounts?: Parameters<typeof createSessionHost>[1]; protectedSession?: Parameters<typeof createSessionHost>[3];
  pluginService?: (id: string, operation: string, payload?: unknown) => Promise<unknown>; target: "desktop" | "web";
}) {
  const builtins = useMemo(() => new Map(bundledPlugins.map(plugin => [plugin.manifest.id, plugin])), [bundledPlugins]);
  const [bundledDisabled, setBundledDisabled] = useState<string[]>([]);
  const [route, setRoute] = useState<string | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [sidebarScrolled, setSidebarScrolled] = useState(false);
  const [diagnosticsSidebar, setDiagnosticsSidebar] = useState<HTMLDivElement | null>(null);
  const [sidebarMount, setSidebarMount] = useState<HTMLDivElement | null>(null);
  const [titleActionsMount, setTitleActionsMount] = useState<HTMLDivElement | null>(null);
  const [history, setHistory] = useState<{ routes: Visit[]; index: number }>({ routes: [{ id: null }], index: 0 });
  const [reported, setReported] = useState<{ id: string; navigation: HostSidebarNavigation }>();
  const lastSession = useRef(new Map<string, string>());
  const replay = useRef<{ id: string; sessionId: string } | undefined>(undefined);
  const [safeUi, setSafeUi] = useState(() => persisted("duya.safeUi", "false") === "true");
  const [startDraft, setStartDraft] = useState<{ id: string; plugin: string; text: string }>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("models");
  const [setupGuideState, setSetupGuideState] = useState<SetupGuidePersistedState>(() => readSetupGuideState());
  const [setupGuideModal, setSetupGuideModal] = useState<{ open: boolean; stepId?: SetupGuideStepId }>({ open: false });
  const [activeTour, setActiveTour] = useState<{
    id: ContextualTourId;
    stepIndex: number;
    trackCompletion: boolean;
  } | null>(null);
  const promptedThisSessionRef = useRef(false);
  const tourCancelRef = useRef<(() => void) | null>(null);
  const stepDoneRef = useRef<Partial<Record<SetupGuideStepId, boolean>>>({});
  const initialWorkbenchRef = useRef<string | undefined>(undefined);
  useEffect(() => () => {
    tourCancelRef.current?.();
    tourCancelRef.current = null;
  }, []);
  const updateSetupGuideState = useCallback((updater: (current: SetupGuidePersistedState) => SetupGuidePersistedState) => {
    setSetupGuideState(current => {
      const next = updater(current);
      if (next !== current) writeSetupGuideState(next);
      return next;
    });
  }, []);
  const markGuideInteraction = useCallback((id: SetupGuideInteractionId) => {
    updateSetupGuideState(current => recordSetupGuideInteraction(current, id));
  }, [updateSetupGuideState]);
  const markTourSeen = useCallback((tourId: ContextualTourId) => {
    updateSetupGuideState(current => markContextualTourSeen(current, tourId));
  }, [updateSetupGuideState]);
  const finishTour = useCallback((tourId: ContextualTourId) => {
    tourCancelRef.current?.();
    tourCancelRef.current = null;
    setActiveTour(current => (current?.id === tourId ? null : current));
    markTourSeen(tourId);
  }, [markTourSeen]);
  const launchTour = useCallback((tourId: ContextualTourId) => {
    const tour = getContextualTour(tourId);
    const firstStep = tour.steps[0];
    if (!firstStep) return;
    tourCancelRef.current?.();
    tourCancelRef.current = requestContextualTourWhenReady({
      targetSelector: contextualTourSelector(firstStep.target),
      onReady: () => {
        tourCancelRef.current = null;
        const trackCompletion = tour.linkedStepId ? !stepDoneRef.current[tour.linkedStepId] : false;
        setActiveTour({ id: tourId, stepIndex: 0, trackCompletion });
      },
      onTimeout: () => {
        tourCancelRef.current = null;
      },
    });
  }, []);
  const setSetupGuideDismissed = useCallback((sidebarDismissed: boolean) => {
    updateSetupGuideState(current => current.sidebarDismissed === sidebarDismissed ? current : { ...current, sidebarDismissed });
  }, [updateSetupGuideState]);
  const openGuideModal = useCallback((stepId?: SetupGuideStepId) => {
    setSetupGuideModal({ open: true, stepId });
  }, []);
  const closeGuideModal = useCallback(() => {
    setSetupGuideModal({ open: false });
  }, []);
  const [view, setView] = useState<View>();
  const [failedView, setFailedView] = useState("");
  const loadedBuiltinsRef = useRef(new Map<string, AgentUiPlugin>());
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [connection, setConnection] = useState<Awaited<ReturnType<ConnectHost>>>();
  const [connecting, setConnecting] = useState(true);
  const [request, setRequest] = useState<ConnectionRequest>({ restart: false });
  const [pluginInitialCategory,setPluginInitialCategory] = useState<"plugins"|"mcp"|"skills">("plugins");
  const [refreshPlugins, setRefreshPlugins] = useState(0);
  const [pluginsLoading, setPluginsLoading] = useState(false);
  const [discovered, setDiscovered] = useState<PluginItem[]>([]);
  const plugins: PluginItem[] = [
    ...bundledPlugins.map(({ manifest, assets }) => ({
      id: manifest.id, name: manifest.name ?? manifest.id, description: manifest.description, version: manifest.version,
      enabled: !bundledDisabled.includes(manifest.id),
      builtin: true, view: manifest.contributes?.ui?.settingsOnly !== true, harness: manifest.agent?.harnessName,
      iconData: manifest.contributes?.ui?.icon ? assets?.[manifest.contributes.ui.icon] : undefined,
    })),
    ...discovered.filter(plugin => !builtins.has(plugin.id) && plugin.id !== rawRoute),
  ];
  const pluginId = plugins.find(item => item.id === route && isLaunchable(item))?.id;
  const sandbox = view && view.id === route && "sandbox" in view ? view.sandbox : undefined;
  const genericHarness = view && view.id === route && "genericHarness" in view ? view.genericHarness : undefined;
  const active = route && !sandbox && !genericHarness
    ? (view && view.id === route && "builtin" in view
      ? view.builtin
      : (pluginId === route && builtins.has(route) ? loadedBuiltinsRef.current.get(route) : undefined))
    : undefined;
  const [palette, setPalette] = useState(() => persisted("duya.palette", ""));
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
  const config = useMemo(() => connection ? configuration(connection.kernel, target,
    request.external || connection.canManageLocalPlugins === false ? undefined : modelCatalog) : undefined, [connection, target, request.external, modelCatalog]);
  const [modelRevision, setModelRevision] = useState(0);
  const workspaceToolHealth = useMemo(() => target === "desktop" && !request.external && pluginService
    ? (retry: boolean) => pluginService("builtin:duya-coding", "workspace-tool-health", retry ? "retry" : "status")
    : undefined, [target, request.external, pluginService]);
  const modelConfig = useMemo(() => config?.agentModels && ({ ...config.agentModels }), [config, modelRevision]);
  useEffect(() => {
    if (config) void config.models().catch(() => {});
  }, [config]);
  const [inventorySource, setInventorySource] = useState<typeof config>();
  const inventoryReady = !connecting && inventorySource === config;
  useEffect(() => {
    let live = true;
    if (config) {
      setPluginsLoading(true);
      void Promise.all([config.plugins(), config.bundledDisabled()]).then(([discovered, disabled]) => {
        if (!live) return;
        setDiscovered(discovered);
        setBundledDisabled(disabled);
      }, e => { if (live) { setDiscovered([]); showError(e); } }).finally(() => {
        if (live) { setPluginsLoading(false); setInventorySource(config); }
      });
    } else {
      setDiscovered([]);
      setPluginsLoading(false);
      setInventorySource(undefined);
    }
    return () => { live = false; };
  }, [config, refreshPlugins]);

  const skillInventory = useMemo(() => connection ? workspaceSkillInventory(new DuyaSessionClient(connection.kernel)) : undefined, [connection]);
  const localSkills = !request.external && connection?.canManageLocalPlugins !== false ? skillManager : undefined;
  const loadSkillInventory = useCallback(async (): Promise<PluginSkill[]> => {
    const plugins = await config?.pluginSkills() ?? [];
    if (!localSkills) return plugins;
    const inventory = await localSkills.list();
    const state = (id: string) => !inventory.disabled.includes(id);
    return [
      ...inventory.personal.map(item => ({ ...item, plugin: zh ? "个人" : "Personal", local: true, enabled: state(item.id) })),
      ...plugins.map(item => {
        const owner = item.id.split("/")[0]!;
        return inventory.managedPlugins.includes(owner) ? { ...item, enabled: state(item.id), author: owner.split(".")[0] } : item;
      }),
    ];
  }, [config, localSkills, zh]);
  const skillHarnesses = useMemo(() => bundledPlugins.filter(plugin => plugin.contractManifest?.agent?.usesLocalSkills
    && !bundledDisabled.includes(plugin.manifest.id)), [bundledPlugins, bundledDisabled]);
  const skillHarnessId = (skillHarnesses.find(plugin => plugin.manifest.id === route) ?? skillHarnesses[0])?.manifest.id;
  useEffect(() => {
    if (!pluginId) return;
    if (initialWorkbenchRef.current === undefined) {
      initialWorkbenchRef.current = pluginId;
    } else if (initialWorkbenchRef.current !== pluginId) {
      markGuideInteraction("switched-harness");
    }
  }, [pluginId, markGuideInteraction]);
  const skillControls = (reference: SkillReference) => {
    if (reference.kind === "workspace") return skillInventory && {
      readMarkdown: () => {
        markGuideInteraction("used-skill");
        return skillInventory.read(reference.workspaceId, reference.id);
      },
    };
    if (!localSkills || !reference.managed) return;
    return {
      readMarkdown: () => {
        markGuideInteraction("used-skill");
        return localSkills.read(reference.id);
      },
      open: () => localSkills.open(reference.id),
      reveal: () => localSkills.open(reference.id, true),
      setEnabled: (enabled: boolean) => {
        markGuideInteraction("used-skill");
        return localSkills.setEnabled(reference.id, enabled);
      },
      uninstall: reference.id.startsWith("personal/") && localSkills.uninstallPersonal
        ? () => localSkills.uninstallPersonal!(reference.id) : undefined,
      trySkill: reference.name && skillHarnessId && connection?.canCreateLocalSessions ? () => {
        markGuideInteraction("used-skill");
        const name = JSON.stringify(reference.name);
        setStartDraft({ id: crypto.randomUUID(), plugin: skillHarnessId, text: zh ? `试用 ${name} 技能：` : `Try the ${name} skill: ` });
        navigate(skillHarnessId);
      } : undefined,
    };
  };
  const sessionHost = useMemo(() => connection && createSessionHost(connection.kernel,
    target === "desktop" && !request.external && connection.canManageLocalPlugins !== false ? marketplaceSkillMounts : undefined,
    ({ harnessSpec, protocol }) => harnessSpec.type === "template" && skillHarnesses.some(plugin =>
      plugin.manifest.agent?.harnessName === harnessSpec.name && plugin.contractManifest?.agent?.protocol.id === protocol),
    target === "desktop" && !request.external ? protectedSession : undefined),
  [connection, target, request.external, marketplaceSkillMounts, protectedSession, skillHarnesses]);
  const viewingRaw = !settingsOpen && route === rawRoute;
  const rawHub = useMemo(() => connection && viewingRaw && new UiSessionHub({
    client: new DuyaSessionClient(connection.kernel),
  }), [connection, viewingRaw]);
  const reportNavigation = useCallback((navigation?: HostSidebarNavigation) => {
    if (!route) return;
    if (navigation?.sessionId) {
      const sessionId = navigation.sessionId;
      if (replay.current?.id === route && replay.current.sessionId !== sessionId) return;
      if (replay.current?.id === route) replay.current = undefined;
      lastSession.current.set(route, sessionId);
      setHistory(current => {
        const visit = current.routes[current.index];
        if (visit.id !== route || visit.sessionId === sessionId) return current;
        const routes = current.routes.slice(0, current.index + 1);
        if (!visit.sessionId) {
          return { ...current, routes: current.routes.map((value, index) => index === current.index ? { id: route, sessionId } : value) };
        }
        routes.push({ id: route, sessionId });
        return { routes, index: routes.length - 1 };
      });
    }
    setReported(current => navigation ? { id: route, navigation } : current?.id === route ? undefined : current);
  }, [route]);
  const activeLocalHarnesses = target === "desktop" && !request.external && connection?.canManageLocalPlugins !== false ? localHarnesses : undefined;
  const genericPlugin = useMemo(() =>
    pluginId && !builtins.has(pluginId)
      ? discovered.find(item => item.id === pluginId && item.enabled && item.harness && !item.view)
      : undefined,
  [pluginId, builtins, discovered]);
  const sidebarHost = useMemo(() => sidebarMount && route && (active || genericHarness) ? {
    mount: sidebarMount, titleActionsMount: titleActionsMount ?? undefined, initialSessionId: lastSession.current.get(route), reportNavigation,
  } : undefined, [sidebarMount, titleActionsMount, route, active, genericHarness, reportNavigation]);
  const contractPlan = useMemo(() => {
    if (connection?.contractPlan) return connection.contractPlan;
    if (!inventoryReady) return undefined;
    const enabled = bundledPlugins.flatMap(({ contractManifest }) => contractManifest && !bundledDisabled.includes(contractManifest.id)
      ? [{ manifest: contractManifest, source: "bundled" as const, pluginDir: "" }] : []);
    return enabled.length ? resolveContractBindings({ plugins: enabled }).plan : undefined;
  }, [connection, inventoryReady, bundledPlugins, bundledDisabled]);
  const embedded = useWorkbenchExtensions(config?.open, discovered,
    inventoryReady && Boolean(active?.workbench) && !safeUi);
  const workbench = useMemo(() => resolveWorkbenchExtensions(embedded, active?.workbench), [embedded, active?.workbench]);
  const agentHost = useMemo<HostContext | undefined>(() => connection && sessionHost ? {
    sidebar: sidebarHost,
    workbenchViews: workbench.views,
    newConversationDraft: startDraft && startDraft.plugin === route ? {
      id: startDraft.id, text: startDraft.text,
      acknowledge: () => setStartDraft(current => current?.id === startDraft.id ? undefined : current),
    } : undefined,
    sessions: sessionHost, locale, theme: resolvedTheme, bridge, contractPlan,
    canCreateLocalSessions: connection.canCreateLocalSessions ?? false,
    notify: setNotice,
    openPluginCenter: section => {
      setPluginInitialCategory(section);setSettingsSection("plugins");setSidebarCollapsed(false);setSettingsOpen(true);
    },
    // Plug-in views manage models through the host, never by reaching into the Kernel client.
    config: modelConfig,
    refreshLocalConnection: target === "desktop" && !request.external ? address => {
      if (address !== connection.address) setTimeout(() => setRequest(previous => previous.external ? previous : { restart: false }), 0);
    } : undefined,
    pluginService: !request.external && route && pluginService ? (operation, payload) => pluginService(route, operation, payload) : undefined,
  } : undefined, [connection, sessionHost, locale, resolvedTheme, bridge, modelConfig, sidebarHost, contractPlan, workbench.views, startDraft, route, request.external, pluginService, target]);

  const currentHarness = plugins.find(item => item.id === route && isWorkbenchHarness(item))?.id;
  const lastHarness = persisted(lastHarnessPreference, "");
  const availableHarness = (plugins.find(item => item.id === lastHarness && isWorkbenchHarness(item))
    ?? plugins.find(isWorkbenchHarness))?.id;
  const needsHarness = inventoryReady && !availableHarness && !pluginId;
  useEffect(() => {
    if (!inventoryReady || route === rawRoute || pluginId) return;
    if (availableHarness) {
      setRoute(availableHarness);
      setHistory(current => ({
        ...current, routes: current.routes.map((visit, i) => i === current.index ? { id: availableHarness } : visit),
      }));
    } else {
      setSettingsOpen(true);
      setSettingsSection("plugins");
    }
  }, [inventoryReady, availableHarness, pluginId, route]);
  useEffect(() => {
    if (inventoryReady && currentHarness) localStorage.setItem(lastHarnessPreference, currentHarness);
  }, [inventoryReady, currentHarness]);
  useEffect(() => {
    let live = true;
    setFailedView("");
    if (pluginId && config) {
      const load = builtins.get(pluginId)?.load;
      if (load) {
        const cached = loadedBuiltinsRef.current.get(pluginId);
        if (cached) {
          setView({ id: pluginId, builtin: cached });
          return () => { live = false; };
        }
        setView(undefined);
        void load().then(builtin => {
          loadedBuiltinsRef.current.set(pluginId, builtin);
          if (live) setView({ id: pluginId, builtin });
        }, () => { if (live) setFailedView(pluginId); });
        return () => { live = false; };
      }
      if (genericPlugin) {
        setView({ id: pluginId, genericHarness: genericPlugin });
        return () => { live = false; };
      }
      setView(undefined);
      void config.open(pluginId).then(sandbox => {
        if (live) setView({ id: pluginId, sandbox });
      }, () => { if (live) setFailedView(pluginId); });
    } else {
      setView(undefined);
    }
    return () => { live = false; };
  }, [pluginId, config, builtins, genericPlugin]);

  function navigate(id: string | null) {
    setSettingsOpen(false);
    replay.current = undefined;
    setRoute(id);
    setHistory(current => {
      if (current.routes[current.index].id === id) return current;
      return { routes: [...current.routes.slice(0, current.index + 1), { id }], index: current.index + 1 };
    });
  }
  const toggle = useCallback(async (id: string, enabled: boolean) => {
    if (!config) return;
    const bundled = builtins.has(id);
    if (!bundled && activeLocalHarnesses && discovered.some(item => item.id === id && Boolean(item.harness))) {
      await activeLocalHarnesses.setEnabled(id, enabled);
      setDiscovered(await config.plugins());
    } else {
      setDiscovered(await config.toggle(id, enabled, bundled));
    }
    if (bundled) setBundledDisabled(await config.bundledDisabled());
    if (!enabled) {
      setRoute(current => current === id ? null : current);
    }
  }, [config, builtins, activeLocalHarnesses, discovered]);

  const themed = !settingsOpen && !safeUi ? active : undefined;
  const chosenPalette = workbench.presets.find(preset => preset.id === palette);
  const themeOverride = shellThemeOverrideCss(themed && { ...themed.themeTokens, ...workbench.themes, ...chosenPalette?.[resolvedTheme] });
  const currentNavigation = !settingsOpen && reported?.id === pluginId ? reported?.navigation : undefined;
  const routeStep = (direction: -1 | 1) => {
    const index = history.index + direction;
    if (index < 0 || index >= history.routes.length) return;
    const visit = history.routes[index];
    replay.current = undefined;
    setSettingsOpen(false);
    setHistory({ routes: history.routes, index });
    if (visit.id && visit.sessionId) {
      const sessionId = visit.sessionId;
      lastSession.current.set(visit.id, sessionId);
      if (visit.id === route && currentNavigation?.sessionId !== sessionId && currentNavigation?.openSession) {
        replay.current = { id: visit.id, sessionId };
        const failed = (error: unknown) => { replay.current = undefined; showError(error); };
        void Promise.resolve(currentNavigation.openSession(sessionId)).catch(failed);
      }
    }
    setRoute(visit.id);
  };
  const back = history.index > 0 ? () => routeStep(-1) : undefined;
  const forward = history.index < history.routes.length - 1 ? () => routeStep(1) : undefined;
  const openSettings = (section?: SettingsSection) => {
    if (section) setSettingsSection(section);
    if(section==="plugins")setPluginInitialCategory("plugins");
    setSidebarCollapsed(false);
    setSettingsOpen(true);
  };
  const closeSettings = () => {
    if (needsHarness) setSettingsSection("plugins");
    else setSettingsOpen(false);
  };
  const toggleSidebar = () => setSidebarCollapsed(value => !value);
  const activeRemoteMcp = connection && !request.external && connection.canManageLocalPlugins !== false &&
    (connection.canManageLocalConnectors ?? connection.mode === "embedded") ? remoteMcp : undefined;
  const activeGuideSurfaceOpen = setupGuideModal.open || (settingsOpen && settingsSection === "guide");
  const setupGuide = useSetupGuideProgress({
    connection,
    connecting,
    config,
    remoteMcp: activeRemoteMcp,
    loadSkillInventory,
    plugins,
    discovered,
    activeSessionId: reported?.navigation?.sessionId,
    route,
    modelRevision,
    refreshPlugins,
    settingsOpen,
    activeSurfaceOpen: activeGuideSurfaceOpen,
    sidebarDismissed: setupGuideState.sidebarDismissed,
    interactions: setupGuideState.interactions,
  });
  stepDoneRef.current = setupGuide.progress.stepDone;
  useEffect(() => {
    if (promptedThisSessionRef.current) return;
    const decision = decideStartupContextualTour({
      progress: setupGuide.progress,
      sidebarDismissed: setupGuideState.sidebarDismissed,
      seenTours: setupGuideState.seenTours ?? [],
      promptedThisSession: promptedThisSessionRef.current,
      activeTourId: activeTour?.id ?? null,
      modalOpen: setupGuideModal.open,
      settingsOpen,
    });
    if (decision.kind === "open") {
      promptedThisSessionRef.current = true;
      launchTour(decision.tourId);
    }
  }, [
    setupGuide.progress,
    setupGuideState.sidebarDismissed,
    setupGuideState.seenTours,
    activeTour,
    setupGuideModal.open,
    settingsOpen,
    launchTour,
  ]);
  useEffect(() => {
    if (!activeTour) return;
    const definition = getContextualTour(activeTour.id);
    if (
      activeTour.trackCompletion &&
      definition.linkedStepId &&
      setupGuide.progress.stepDone[definition.linkedStepId]
    ) {
      finishTour(definition.id);
      return;
    }
    if (
      definition.passiveStartup &&
      (setupGuideModal.open || settingsOpen || setupGuideState.sidebarDismissed || setupGuide.progress.complete)
    ) {
      finishTour(definition.id);
    }
  }, [
    activeTour,
    setupGuide.progress,
    setupGuideModal.open,
    settingsOpen,
    setupGuideState.sidebarDismissed,
    finishTour,
  ]);
  const launchableOptions = plugins.filter(item => isWorkbenchHarness(item) || (item.builtin && isLaunchable(item)));
  const defaultGuideWorkbenchId = (plugins.find(item => item.id === currentHarness) ?? plugins.find(isWorkbenchHarness) ?? launchableOptions[0])?.id;
  const setupGuideActions: SetupGuideActions = {
    openSettings: (section) => {
      openSettings(section);
      if (section === "models") launchTour("models-setup");
      else if (section === "kernel") launchTour("kernel-overview");
    },
    openPluginCenter: (category) => {
      setPluginInitialCategory(category);
      setSettingsSection("plugins");
      setSidebarCollapsed(false);
      setSettingsOpen(true);
      if (category === "mcp") launchTour("mcp-tools");
      else if (category === "skills") launchTour("skills-explore");
    },
    openDiagnostics: connection ? () => {
      setSidebarCollapsed(false);
      navigate(rawRoute);
    } : undefined,
    startGuidedPrompt: connection?.canCreateLocalSessions && defaultGuideWorkbenchId ? () => {
      setStartDraft({
        id: crypto.randomUUID(),
        plugin: defaultGuideWorkbenchId,
        text: zh ? "请简要梳理当前工作区的目录结构和核心模块。" : "Give me a brief overview of this workspace's layout and main modules.",
      });
      navigate(defaultGuideWorkbenchId);
    } : undefined,
    openWorkbench: (id) => {
      navigate(id);
      launchTour("harness-switch");
    },
    alternateWorkbenches: launchableOptions
      .filter(item => item.id !== pluginId)
      .map(item => ({ id: item.id, name: item.name })),
    defaultWorkbenchId: defaultGuideWorkbenchId,
  };
  const titleBar = <WorkbenchTitleBar
    actions={<div ref={setTitleActionsMount} className="duya-window-actions" data-duya-workbench="title-actions" hidden={settingsOpen || !active}
      data-duya-plugin={settingsOpen ? undefined : active?.id} />}
    title={settingsOpen ? "" : currentNavigation?.title ?? (route === rawRoute
      ? t("Kernel diagnostics", "Kernel 诊断") : plugins.find(item => item.id === route)?.name ?? t("Workbench", "工作台"))}
    sidebar={{ label: sidebarCollapsed ? t("Show sidebar", "展开侧栏") : t("Hide sidebar", "收起侧栏"),
      expanded: !sidebarCollapsed, scrolled: sidebarScrolled, onClick: toggleSidebar }}
    back={{ label: t("Back", "后退"), onClick: back }}
    forward={{ label: t("Forward", "前进"), onClick: forward }}
    menu={<AppMenu bridge={bridge} zh={zh} collapsed={sidebarCollapsed} toggleSidebar={toggleSidebar}
      settings={() => openSettings()} home={() => openSettings("plugins")} openGuide={() => openGuideModal()} back={back} forward={forward} onError={showError} />} />;
  const rail = <ActivityRail label={t("Workbench navigation", "工作台导航")}>
    <div className="duya-sidebar-body" onScroll={event => setSidebarScrolled(event.currentTarget.scrollTop > 0.5)}>
      {settingsOpen && <SettingsNavigation<SettingsSection>
        label={t("Settings categories", "设置分类")} active={settingsSection} onSelect={setSettingsSection}
        backLabel={t("Back", "返回")} onBack={closeSettings}
        searchLabel={t("Search settings", "搜索设置")} emptyLabel={t("No matching settings", "未找到匹配的设置")}
        items={settingsSections.map(([id, en, cn]) => ({ id, label: t(en, cn), icon: <Icon name={id === "plugins" ? "plugin" : id === "guide" ? "backgroundTasks" : id} /> }))} />}
      {viewingRaw && <div ref={setDiagnosticsSidebar} />}
      <div hidden={settingsOpen || viewingRaw} data-duya-plugin={active?.id ?? genericHarness?.id}>
        <div ref={setSidebarMount} data-duya-workbench="sidebar-slot" />
      </div>
    </div>
    <div className="duya-sidebar-bottom">
      {!settingsOpen && !viewingRaw && (
        <SetupGuideSidebarEntry
          progress={setupGuide.progress}
          dismissed={setupGuideState.sidebarDismissed}
          active={setupGuideModal.open}
          zh={zh}
          onOpen={stepId => openGuideModal(stepId)}
          onHide={() => setSetupGuideDismissed(true)}
        />
      )}
      <footer className="duya-sidebar-footer">
        <span data-contextual-tour-target="harness-switcher" style={{ display: "inline-flex", justifySelf: "start", maxInlineSize: "100%", minInlineSize: 0 }}>
          <HarnessSwitcher current={pluginId} label={t("Switch Harness", "切换 Harness")} fallback={t("Harnesses", "Harness")}
            hub={{ label: t("Plugin Hub", "插件中心"), open: () => openSettings("plugins") }}
            configureLabel={t("Configure a new Harness…", "配置新 Harness…")} onConfigure={() => openSettings("plugins")}
            options={launchableOptions.map(item => ({
              id: item.id, label: item.name, icon: "plugin", iconSrc: pluginIconSrc(item.iconData),
            }))} onSelect={navigate} />
        </span>
        <span data-contextual-tour-target="settings-button" style={{ display: "inline-flex" }}>
          <IconButton icon="settings" label={t("Settings", "设置")} onClick={() => openSettings()} />
        </span>
      </footer>
    </div>
  </ActivityRail>;

  return <ShellFrame theme={resolvedTheme} activePlugin={pluginId} settings={settingsOpen} rail={rail}
    sidebarCollapsed={sidebarCollapsed} sidebarResizeLabel={zh ? "调整左侧栏宽度" : "Resize left sidebar"} titleBar={titleBar}>
      {themeOverride && createPortal(<style id="duya-desktop-override">{themeOverride}</style>, document.head)}
      {error && <ShellBanner role="alert">{error}</ShellBanner>}
      {notice && <ShellBanner role="status">{notice} <Button onClick={() => setNotice("")}>{t("Dismiss", "关闭")}</Button></ShellBanner>}
      {!settingsOpen && !pluginId && route !== rawRoute && <ShellBanner role="status">
        {t("Loading Harnesses…", "正在加载 Harness…")}
      </ShellBanner>}
      {settingsOpen && settingsSection === "plugins" && <>
        <PluginHub initialCategory={needsHarness && pluginInitialCategory==="plugins" ? "harnesses" : pluginInitialCategory} zh={zh} connected={Boolean(connection)} connecting={connecting} refreshing={pluginsLoading}
          localHarnessManager={target === "desktop" && localHarnesses && connection && !request.external &&
            connection.canManageLocalConnectors === true ? <LocalHarnessManager port={localHarnesses} zh={zh}
              onChanged={() => setRefreshPlugins(value => value + 1)} /> : undefined}
          plugins={plugins} open={navigate} connect={() => openSettings("kernel")}
          refresh={() => setRefreshPlugins(value => value + 1)} toggle={toggle} loadMcp={config?.mcp} workspaceToolHealth={workspaceToolHealth}
          remoteMcpNeedsConnection={target === "desktop" && Boolean(remoteMcp) && !request.external && !connection}
          remoteMcp={activeRemoteMcp}
          localHarnesses={activeLocalHarnesses}
          chooseDirectory={bridge.chooseDirectory}
          skills={skillInventory} loadPluginSkills={loadSkillInventory} skillControls={skillControls} marketplace={marketplace}
          marketplaceCanInstall={target === "desktop" && Boolean(connection) && !request.external && !connecting && connection?.canManageLocalPlugins !== false} renderPluginSettings={item => {
            const bundled = builtins.get(item.id);
            return bundled && agentHost ? <SelectedPluginSettings openProvider={navigate} key={item.id} bundled={bundled} host={{
              ...agentHost, pluginService: !request.external && pluginService ?
                (operation, payload) => pluginService(item.id, operation, payload) : undefined,
            }} zh={zh}
              settingsFor={!request.external || target === "web" ? config?.settingsFor : undefined}
              providers={bundledPlugins.flatMap(plugin => plugin.contractManifest && !bundledDisabled.includes(plugin.manifest.id)
                ? [plugin.contractManifest] : [])} /> : null;
          }} renderPluginAccess={item => <DeclaredPluginAccess manifest={builtins.get(item.id)?.contractManifest} zh={zh} />} />
      </>}
      {viewingRaw && (rawHub
        ? <RawSessionView hub={rawHub} zh={zh} sidebar={diagnosticsSidebar} onBack={() => { navigate(null); openSettings("kernel"); }} />
        : <ShellBanner role="status">{t("Kernel offline", "Kernel 未连接")}</ShellBanner>)}
      {settingsOpen && settingsSection === "guide" && <SetupGuideSettingsView
        progress={setupGuide.progress}
        interactions={setupGuideState.interactions}
        sidebarDismissed={setupGuideState.sidebarDismissed}
        zh={zh}
        onRestoreSidebar={() => setSetupGuideDismissed(false)}
        onRefresh={setupGuide.refresh}
        actions={setupGuideActions} />}
      {settingsOpen && settingsSection !== "plugins" && settingsSection !== "guide" && <Settings section={settingsSection} zh={zh}
        safeUi={safeUi} setSafeUi={value=>{localStorage.setItem("duya.safeUi", String(value));setSafeUi(value);}} theme={theme} setTheme={value=>{localStorage.setItem("duya.theme",value);setThemeState(value);}}
        locale={lang} setLocale={value=>{localStorage.setItem("duya.locale",value);setLocaleState(value);}}
        address={connection?.address} connecting={connecting} embedded={connection?.mode === "embedded"} reconnect={restart=>setRequest(previous=>({restart, external: previous.external}))}
        connectExternal={(address, token)=>setRequest({restart:false,external:{address,token}})} useLocal={()=>setRequest({restart:false})}
        palette={chosenPalette?.id ?? ""} palettes={workbench.presets}
        setPalette={value => { localStorage.setItem("duya.palette", value); setPalette(value); }}
        openDiagnostics={connection ? () => { setSidebarCollapsed(false); navigate(rawRoute); } : undefined}
        loadModels={config?.models} listModelCapabilities={config?.modelCapabilities} saveModel={config?.saveModel} connectModelProvider={config?.connectModelProvider}
        setModelEnabled={config?.setModelEnabled} onModelsChanged={() => setModelRevision(value => value + 1)}
        saveModelWithApiKey={config?.saveModelWithApiKey} testModelApiKey={config?.testModelApiKey} />}
      {pluginId && <PluginViewport id={pluginId} hidden={settingsOpen}>
      {agentHost && <PluginBoundary key={pluginId} message={t("The plug-in view failed to load.", "插件界面加载失败。")}>
        <Suspense fallback={<p>{t("Loading plug-in…", "正在加载插件…")}</p>}>{active?.View ? <active.View host={agentHost} /> : genericHarness ? <GenericHarnessWorkbench plugin={genericHarness} host={agentHost} /> : sandbox && connection && <SandboxPluginFrame view={sandbox} kernel={connection.kernel}
          endpoint={connection.address} installedApps={target === "desktop" && !request.external && connection.mode === "embedded" && sandbox.scopes?.includes("session:own") && !Object.hasOwn(sandboxSessions, pluginId) ? installedApps : undefined} adapter={Object.hasOwn(sandboxSessions, pluginId) ? sandboxSessions[pluginId] : undefined} />}</Suspense>      </PluginBoundary>}
      {failedView === pluginId && <ShellBanner role="alert">{t("The plug-in view failed to load.", "插件界面加载失败。")}</ShellBanner>}
      {failedView !== pluginId && (!agentHost || (!active && !sandbox && !genericHarness)) &&
        <ShellBanner role="status">{connecting || connection ? t("Loading plug-in…", "正在加载插件…") : t("Kernel offline", "Kernel 未连接")}</ShellBanner>}
      </PluginViewport>}
      {setupGuideModal.open && <SetupGuideModal
        requestedStepId={setupGuideModal.stepId}
        progress={setupGuide.progress}
        interactions={setupGuideState.interactions}
        sidebarDismissed={setupGuideState.sidebarDismissed}
        zh={zh}
        onClose={closeGuideModal}
        onHideFromSidebar={() => setSetupGuideDismissed(true)}
        onRefresh={setupGuide.refresh}
        actions={setupGuideActions} />}
      {activeTour && <ContextualTourOverlay
        tour={getContextualTour(activeTour.id)}
        stepIndex={activeTour.stepIndex}
        zh={zh}
        onStepChange={nextIndex => setActiveTour(current => (current ? { ...current, stepIndex: nextIndex } : null))}
        onFinish={() => finishTour(activeTour.id)}
        onDismiss={() => finishTour(activeTour.id)} />}
  </ShellFrame>;
}
