import React, { useEffect, useRef, useState, type ReactNode } from "react";
import { Button, Dialog, Icon, IconButton, Menu, MenuItem, MenuSubmenu, Select, Switch } from "@duya/ui/primitives";
import { SettingsGroup, SettingsLayout, SettingsRow, SettingsSection } from "@duya/ui/settings";
import { PluginHubEmpty, PluginHubGroup, PluginHubItem, PluginHubList, PluginHubSearch } from "@duya/ui/shell";
import { pluginIconSrc, type LocalHarnessInspection, type LocalHarnessPort, type McpInventory, type PluginItem, type PluginSkill } from "./configuration";
import { hostConnectorForPlugin, type MarketplacePort } from "@duya/plugin";
import { officialMarketplaceIcon } from "./marketplace-icons";
import { RemoteMcpSettings } from "./remote-mcp-settings";
import { McpToolList } from "./mcp-tool-list";
import type { RemoteMcpAccount, RemoteMcpPort } from "./mcp-connection-port";
import { Marketplace } from "./marketplace";
import { SkillDetails, SkillRow, type SkillControls, type SkillPresentation, type SkillReference } from "./skill-hub";
export type { SkillControls, SkillReference } from "./skill-hub";
import type { WorkspaceSkill, workspaceSkillInventory } from "./workspace-skills";

export const isLaunchablePlugin = (item: PluginItem) => item.enabled && (Boolean(item.view) || Boolean(item.harness));
const previewLimit = 5;
type Category = "apps" | "plugins" | "harnesses" | "mcp" | "skills" | "marketplace";
type Scope = "all" | "builtin" | "installed";
type McpScope = "all" | "configured" | "mounted";
type SkillsScope = "all" | "personal" | "plugin" | "workspace";
type Status = "all" | "enabled" | "disabled";
type Order = "asc" | "desc";
type Grouping = "source" | "none";
type Detail = { type: Category | "plugin-skill" | "connector"; id: string } | { type: "mcp-help" | "skills-help" };

interface HubProps {
  localHarnessManager?: ReactNode;
  initialCategory?: Exclude<Category, "marketplace">;
  marketplace?: MarketplacePort;
  marketplaceCanInstall?: boolean;
  zh: boolean;
  connected: boolean;
  connecting: boolean;
  refreshing: boolean;
  plugins: readonly PluginItem[];
  open(id: string): void;
  renderPluginSettings?(item: PluginItem): ReactNode;
  renderPluginAccess?(item: PluginItem): ReactNode;
  connect(): void;
  refresh(): void;
  toggle(id: string, enabled: boolean): Promise<void>;
  workspaceToolHealth?: (retry: boolean) => Promise<unknown>;
  loadMcp?: () => Promise<McpInventory[]>;
  remoteMcp?: RemoteMcpPort;
  remoteMcpNeedsConnection?: boolean;
  loadPluginSkills?: () => Promise<PluginSkill[]>;
  skillControls?: (reference: SkillReference) => SkillControls | undefined;
  skills?: ReturnType<typeof workspaceSkillInventory>;
  localHarnesses?: LocalHarnessPort;
  chooseDirectory?: () => Promise<string | null>;
}

export function PluginHub({ zh, connected, connecting, refreshing, plugins, localHarnessManager, localHarnesses, chooseDirectory, open, renderPluginSettings, renderPluginAccess, connect, refresh, toggle, loadMcp, workspaceToolHealth, remoteMcp, remoteMcpNeedsConnection, skills, loadPluginSkills, skillControls, marketplace, marketplaceCanInstall = false, initialCategory = "plugins" }: HubProps) {  const [category, setCategory] = useState<Category>(initialCategory);
  useEffect(() => {
    setCategory(initialCategory);
  }, [initialCategory]);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<Scope>("all");
  const [mcpScope, setMcpScope] = useState<McpScope>("all");
  const [skillsScope, setSkillsScope] = useState<SkillsScope>("all");
  const [skillsGroup, setSkillsGroup] = useState<"source" | "author">("source");
  const [skillsSort, setSkillsSort] = useState<"name" | "author">("name");
  const [status, setStatus] = useState<Status>("all");
  const [order, setOrder] = useState<Order>("asc");
  const [grouping, setGrouping] = useState<Grouping>("source");
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [detail, setDetail] = useState<Detail>();
  const [pending, setPending] = useState<string>();
  const [error, setError] = useState("");
  const [pluginError, setPluginError] = useState<{ id: string; message: string }>();
  const [mcp, setMcp] = useState<McpInventory[]>();
  const [mcpAccounts, setMcpAccounts] = useState<ReadonlyMap<string, RemoteMcpAccount>>(() => new Map());
  const [mcpPresets, setMcpPresets] = useState<Awaited<ReturnType<RemoteMcpPort["list"]>>["presets"]>([]);
  const [health, setHealth] = useState<unknown>();
  const [mcpError, setMcpError] = useState(false);
  const [mcpRevision, setMcpRevision] = useState(0);
  const refreshMcp = () => setMcpRevision(value => value + 1);
  useEffect(() => {
    if (category !== "mcp" || health !== "starting" || !connected) return;
    const timer = setTimeout(refreshMcp, 2000);
    return () => clearTimeout(timer);
  }, [category, health, connected, mcpRevision]);
  const [pluginSkills, setPluginSkills] = useState<PluginSkill[]>();
  const [pluginSkillError, setPluginSkillError] = useState(false);
  const [workspaces, setWorkspaces] = useState<Awaited<ReturnType<NonNullable<HubProps["skills"]>["workspaces"]>>>();
  const [workspace, setWorkspace] = useState("");
  const [workspaceSkills, setWorkspaceSkills] = useState<WorkspaceSkill[]>();
  const [skillError, setSkillError] = useState(false);
  const [skillRevision, setSkillRevision] = useState(0);
  const skillRunning = useRef(false);
  const [skillPending, setSkillPending] = useState<string>();
  const [skillActionError, setSkillActionError] = useState<{ key: string; message: string }>();
  const [skillEnabled, setSkillEnabled] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const [marketFilters, setMarketFilters] = useState<HTMLDivElement | null>(null);
  const [marketDetail, setMarketDetail] = useState(false);
  const [marketRevision, setMarketRevision] = useState(0);
  const [harnessInspection, setHarnessInspection] = useState<LocalHarnessInspection>();
  const [harnessInspecting, setHarnessInspecting] = useState(false);
  const [harnessInstalling, setHarnessInstalling] = useState(false);
  const [harnessError, setHarnessError] = useState("");
  const [uninstallConfirmId, setUninstallConfirmId] = useState<string>();
  const [uninstallingId, setUninstallingId] = useState<string>();
  useEffect(() => { if (!marketplace && category === "marketplace") setCategory("plugins"); }, [marketplace, category]);
  const pluginCategory = category === "plugins" || category === "harnesses";
  const t = (en: string, cn: string) => zh ? cn : en;

  useEffect(() => {
    if ((category !== "mcp" && category !== "apps") || !connected) return;
    let alive = true;
    setMcp(undefined);
    setMcpError(false);
    setMcpAccounts(new Map());
    // Account metadata adds display names only; the Kernel inventory determines which services are mounted.
    void (async () => {
      if (category === "mcp" && workspaceToolHealth) {
        const status = await workspaceToolHealth(false).catch(() => undefined);
        if (!alive) return;
        setHealth(status);
      }
      const inventory = await remoteMcp?.list().catch(() => { if (alive) setMcpError(true); return undefined; });
      if (!alive) return;
      setMcpAccounts(new Map(inventory?.accounts.map(account => [account.id, account])));
      setMcpPresets(inventory?.presets ?? []);
      const items = loadMcp ? await loadMcp() : [];
      if (alive) setMcp(items);
    })().catch(() => { if (alive) setMcpError(true); });
    return () => { alive = false; };
  }, [category, connected, loadMcp, remoteMcp, mcpRevision, workspaceToolHealth]);

  useEffect(() => {
    if (category !== "skills" || !skills) return;
    let alive = true;
    setWorkspaces(undefined);
    void skills.workspaces().then(items => {
      if (!alive) return;
      setWorkspaces(items);
      setWorkspace(current => items.some(item => item.id === current) ? current : "");
    }, () => { if (alive) setWorkspaces([]); });
    return () => { alive = false; };
  }, [category, skills, skillRevision]);

  useEffect(() => {
    if (category !== "skills" || !skills || !workspace) return;
    let alive = true;
    setWorkspaceSkills(undefined);
    setSkillError(false);
    void skills.list(workspace).then(items => { if (alive) setWorkspaceSkills(items); }, () => { if (alive) setSkillError(true); });
    return () => { alive = false; };
  }, [category, skills, workspace, skillRevision]);

  useEffect(() => {
    if (category !== "skills" || !loadPluginSkills) return;
    let alive = true;
    setPluginSkills(undefined);
    setPluginSkillError(false);
    void loadPluginSkills().then(items => { if (alive) setPluginSkills(items); }, () => { if (alive) setPluginSkillError(true); });
    return () => { alive = false; };
  }, [category, loadPluginSkills, skillRevision]);

  const term = query.trim().toLocaleLowerCase();
  const matches = (...values: (string | undefined)[]) => values.some(value => value?.toLocaleLowerCase().includes(term));
  const compare = (a: string, b: string) => (order === "asc" ? 1 : -1) * a.localeCompare(b, zh ? "zh" : "en", { numeric: true });
  const sourceLabel = (key: Scope) => ({
    all: t("All sources", "全部来源"), builtin: t("Built-in", "内置"), installed: t("Kernel plug-ins", "Kernel 插件"),
  })[key];
  const stateLabel = (key: Status) => ({
    all: t("Any status", "全部状态"), enabled: t("Enabled", "已启用"), disabled: t("Disabled", "已停用"),
  })[key];
  const mcpSources: Record<McpScope, string> = {
    all: sourceLabel("all"), configured: t("Configuration file", "配置文件"), mounted: t("Kernel mounts", "Kernel 挂载"),
  };
  const skillSources: Record<SkillsScope, string> = {
    all: t("All", "全部"), personal: t("Local", "本地"), plugin: t("Plug-ins", "插件"), workspace: t("Workspace", "工作区"),
  };
  const sourceOptions = category === "mcp"
    ? (["all", "configured", "mounted"] as const).map(key => ({ key, label: mcpSources[key], selected: key === mcpScope, select: () => setMcpScope(key) }))
    : category === "skills"
      ? (["all", "personal", "workspace", "plugin"] as const).map(key => ({ key, label: skillSources[key], selected: key === skillsScope, select: () => setSkillsScope(key) }))
      : (["all", "builtin", "installed"] as const).map(key => ({ key, label: sourceLabel(key), selected: key === scope, select: () => setScope(key) }));
  const selectedSource = sourceOptions.find(option => option.selected)?.label ?? sourceLabel("all");
  const activeFilters = pluginCategory ? scope !== "all" || status !== "all" : category === "mcp" ? mcpScope !== "all" : category === "skills" && skillsScope !== "all";
  const showPluginSkills = skillsScope !== "workspace";
  const showWorkspaceSkills = skillsScope === "workspace";
  const visiblePlugins = plugins.filter(item => (category !== "harnesses" || !!item.harness) && matches(item.name, item.description, item.id, item.harness)
    && (scope === "all" || Boolean(item.builtin) === (scope === "builtin"))
    && (status === "all" || item.enabled === (status === "enabled"))).sort((a, b) => compare(a.name, b.name));
  const mcpName = (item: McpInventory) => {
    const account = mcpAccounts.get(item.id);
    return account ? `${account.preset === "github" ? "GitHub" : account.preset} · ${account.label}` : item.displayName ?? item.id;
  };
  const visibleMcp = (connected ? mcp ?? [] : []).filter(item => matches(item.id, mcpName(item))
    && (category === "apps" || mcpScope === "all" || (mcpScope === "configured" ? item.enabled !== undefined : item.mounted))).sort((a, b) => compare(mcpName(a), mcpName(b)));
  const visibleSkills = (workspaceSkills ?? []).filter(item => matches(item.name, item.description)).sort((a, b) => compare(a.name, b.name));
  const selectedSkill = detail?.type === "skills" ? workspaceSkills?.find(item => item.id === detail.id) : undefined;
  const selectedPluginSkill = detail?.type === "plugin-skill" ? pluginSkills?.find(item => item.id === detail.id) : undefined;
  const author = (item: PluginSkill) => item.author || (item.local ? t("Personal", "个人") : t("Unknown author", "未知作者"));
  const visiblePluginSkills = (pluginSkills ?? [])
    .filter(item => (skillsScope !== "personal" || item.local) && (skillsScope !== "plugin" || !item.local)
      && matches(item.name, item.description, item.plugin, item.author))
    .sort((a, b) => (skillsSort === "author" ? compare(author(a), author(b)) : 0) || compare(a.name, b.name));
  const pluginSkillGroups = new Map<string, PluginSkill[]>();
  if (category === "skills" && showPluginSkills) {
    for (const item of visiblePluginSkills) {
      const name = skillsGroup === "author" ? author(item) : item.plugin;
      const items = pluginSkillGroups.get(name);
      if (items) items.push(item); else pluginSkillGroups.set(name, [item]);
    }
  }
  const selectedPlugin = detail?.type === "plugins" ? plugins.find(item => item.id === detail.id) : undefined;
  const selectedPreset = selectedPlugin?.enabled ? hostConnectorForPlugin(selectedPlugin.id) : undefined;
  const [registeredPreset, setRegisteredPreset] = useState<string>();
  useEffect(() => {
    setRegisteredPreset(undefined);
    if (!connected || !remoteMcp || !selectedPreset) return;
    let live = true;
    void remoteMcp.list().then(value => {
      if (live && value.presets.some(preset => preset.id === selectedPreset)) setRegisteredPreset(selectedPreset);
    }, () => {});
    return () => { live = false; };
  }, [connected, remoteMcp, selectedPreset, mcpRevision]);
  const selectedMcp = detail?.type === "mcp" ? mcp?.find(item => item.id === detail.id) : undefined;
  const selectedMcpAccount = selectedMcp && mcpAccounts.get(selectedMcp.id);
  const selectedConnector = detail?.type === "connector" && mcpPresets.find(item => item.id === detail.id);
  const visibleConnectors = remoteMcp && (category === "apps" || mcpScope === "all") ? mcpPresets.filter(item => matches(item.id, item.name)) : [];
  const connectorStatus = (preset: string) => {
    const accounts = [...mcpAccounts.values()].filter(account => account.preset === preset);
    const count = accounts.filter(account => account.state === "connected").length;
    return count ? t(`${count} connected`, `${count} 个账号已连接`)
      : accounts.some(account => account.state === "needs-sign-in") ? t("Sign-in required", "需要重新授权")
        : accounts.length ? t("Unavailable", "暂不可用") : t("Not connected", "未连接");
  };
  const liveTools = new Map(selectedMcpAccount?.tools?.map(tool => [tool.name, tool]));
  const mcpStatus = (item: McpInventory) => item.mounted ? t("Mounted", "已挂载") : item.enabled === false ? t("Disabled", "已停用") : t("Configured · not mounted", "已配置 · 未挂载");
  const close = () => {
    setDetail(undefined);
    setError("");
    setPluginError(undefined);
    setUninstallConfirmId(undefined);
  };
  const closeHarnessDialog = () => {
    if (harnessInstalling) return;
    setHarnessInspection(undefined);
    setHarnessError("");
  };
  const inspectLocalHarness = async () => {
    if (!localHarnesses || !chooseDirectory || harnessInspecting) return;
    setHarnessError("");
    setHarnessInspecting(true);
    try {
      const dir = await chooseDirectory();
      if (!dir) return;
      const inspection = await localHarnesses.inspect(dir);
      setHarnessInspection(inspection);
    } catch (cause) {
      setHarnessError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setHarnessInspecting(false);
    }
  };
  const confirmInstallLocalHarness = async () => {
    if (!localHarnesses || !harnessInspection || harnessInstalling) return;
    setHarnessError("");
    setHarnessInstalling(true);
    try {
      const result = await localHarnesses.install(harnessInspection.sourceDir);
      if (result.registered.includes(harnessInspection.harnessName)) {
        setDetail({ type: "plugins", id: result.id });
      } else {
        setHarnessError(t("Installed, but the Kernel did not register this Harness. Reconnect and check its dependencies.",
          "已安装，但内核未注册此 Harness。请重新连接并检查依赖。"));
      }
      setHarnessInspection(undefined);
      refresh();
    } catch (cause) {
      setHarnessError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setHarnessInstalling(false);
    }
  };
  const confirmUninstallLocalHarness = async (item: PluginItem) => {
    if (!localHarnesses || uninstallingId) return;
    setPluginError(undefined);
    setUninstallingId(item.id);
    try {
      await localHarnesses.uninstall(item.id);
      setUninstallConfirmId(undefined);
      close();
      refresh();
    } catch (cause) {
      setPluginError({
        id: item.id,
        message: cause instanceof Error ? cause.message : t("Couldn’t uninstall the Harness. Try again.", "未能卸载 Harness，请重试。"),
      });
    } finally {
      setUninstallingId(undefined);
    }
  };
  const changeEnabled = async (item: PluginItem) => {
    setPluginError(undefined);
    setPending(item.id);
    try {
      await toggle(item.id, !item.enabled);
      if (remoteMcp && hostConnectorForPlugin(item.id)) {
        await remoteMcp.list().catch(() => {});
        refreshMcp();
      }
    }
    catch { setPluginError({ id: item.id, message: t("Couldn’t change the plug-in. Try again.", "未能更改插件状态，请重试。") }); }
    finally { setPending(undefined); }
  };

  function group<T>(key: string, title: string, items: readonly T[], render: (item: T) => ReactNode) {
    if (!items.length) return null;
    const expandedGroup = expanded.has(key);
    return <div className="duya-hub-group" key={key}>
      <PluginHubGroup title={title} count={items.length}>
        {(expandedGroup ? items : items.slice(0, previewLimit)).map(render)}
      </PluginHubGroup>
      {items.length > previewLimit && <Button className="duya-hub-more" aria-expanded={expandedGroup} onClick={() => {
        setExpanded(previous => {
          const next = new Set(previous);
          if (next.has(key)) next.delete(key); else next.add(key);
          return next;
        });
      }}>{expandedGroup ? t("Show less", "收起") : t(`Show ${items.length - previewLimit} more`, `再显示 ${items.length - previewLimit} 个`)}
        <Icon name="chevronDown" size="sm" />
      </Button>}
    </div>;
  }
  const pluginRow = (item: PluginItem) => <PluginHubItem key={item.id} title={item.name} description={category === "harnesses" ? item.harness : item.description}
    status={!item.enabled ? stateLabel("disabled") : undefined}
    image={pluginIconSrc(item.iconData) ?? officialMarketplaceIcon(item.id)}
    icon={item.id === "duya-official.theme-presets" ? "appearance" : "plugin"} label={t(`Details for ${item.name}`, `查看 ${item.name} 详情`)}
    onDetails={() => { setError(""); setDetail({ type: "plugins", id: item.id }); }}
    actions={[undefined, undefined, isLaunchablePlugin(item) && <IconButton icon="forward" label={t(`Open ${item.name}`, `打开 ${item.name}`)}
      disabled={!connected} onClick={() => open(item.id)} />]} />;
  const noResults = (text: string) => <p className="duya-hub-empty" role="status">{text}</p>;
  function skillView(reference: SkillReference, item: WorkspaceSkill | PluginSkill) {
    const key = JSON.stringify([reference.kind, reference.id, reference.kind === "workspace" ? reference.workspaceId : reference.plugin]);
    const hostControls = skillControls?.(reference);
    const controls = hostControls && { ...hostControls, enabled: skillEnabled.get(key) ?? hostControls.enabled ?? ("enabled" in item ? item.enabled : undefined) };
    const presentation: SkillPresentation = {
      name: item.name,
      description: item.description,
      controls,
    };
    const run = (action: () => void | Promise<void>) => {
      if (skillRunning.current) return;
      skillRunning.current = true;
      setSkillActionError(undefined);
      setSkillPending(key);
      void Promise.resolve().then(action).catch(() => {
        setSkillActionError({ key, message: t("Couldn’t complete this skill action. Try again.", "无法完成此技能操作，请重试。") });
      }).finally(() => { skillRunning.current = false; setSkillPending(undefined); });
    };
    const changeEnabled = (next: boolean) => {
      const mutate = controls?.setEnabled;
      if (!mutate) return;
      run(async () => {
        await mutate(next);
        setSkillEnabled(previous => new Map(previous).set(key, next));
      });
    };
    return { key, presentation, run, changeEnabled };
  }
  function skillRow(reference: SkillReference, item: WorkspaceSkill | PluginSkill) {
    const { key, presentation, run, changeEnabled } = skillView(reference, item);
    return <SkillRow key={key} skill={presentation} t={t} run={run} changeEnabled={changeEnabled}
      busy={skillPending === key} openDetails={() => {
        setSkillActionError(undefined);
        setDetail({ type: reference.kind === "plugin" ? "plugin-skill" : "skills", id: item.id });
      }} />;
  }
  function renderSkillDetails(reference: SkillReference, item: WorkspaceSkill | PluginSkill) {
    const { key, presentation, run, changeEnabled } = skillView(reference, item);
    return <SkillDetails key={key} skill={presentation} t={t} run={run} changeEnabled={changeEnabled} busy={skillPending === key}
      error={skillActionError?.key === key ? skillActionError.message : undefined} close={close} onUninstall={async () => {
        await presentation.controls?.uninstall?.();
        setSkillEnabled(previous => { const next = new Map(previous); next.delete(key); return next; });
        close();
        setSkillRevision(value => value + 1);
      }} />;
  }
  const sorting = <MenuSubmenu label={t("Sort by", "排序方式")} placement="left-start">
    <MenuItem checked={order === "asc"} onClick={() => setOrder("asc")}>{t("Name A–Z", "名称升序")}</MenuItem>
    <MenuItem checked={order === "desc"} onClick={() => setOrder("desc")}>{t("Name Z–A", "名称降序")}</MenuItem>
  </MenuSubmenu>;

  if (selectedPlugin) {
    const showPlugin = () => open(selectedPlugin.id);
    const isLocalHarness = !selectedPlugin.builtin && Boolean(selectedPlugin.harness);
    const confirmingUninstall = uninstallConfirmId === selectedPlugin.id;
    const busy = !connected || refreshing || pending !== undefined || uninstallingId !== undefined;
    return <SettingsLayout title={selectedPlugin.name}>
      <Button className="duya-settings-nav-button duya-settings-back" onClick={close}>
        <Icon name="back" />{t("Back to plug-ins", "返回插件列表")}
      </Button>
      {renderPluginSettings?.(selectedPlugin)}
      <SettingsSection title={t("About", "插件信息")}>
        {selectedPlugin.description && <p className="duya-settings-description">{selectedPlugin.description}</p>}
        <SettingsGroup>
          <SettingsRow title={t("Identifier", "标识符")} control={<span className="duya-settings-value">{selectedPlugin.id}</span>} />
          {selectedPlugin.version && <SettingsRow title={t("Version", "版本")} control={<span className="duya-settings-value">{selectedPlugin.version}</span>} />}
          <SettingsRow title={t("Source", "来源")} control={sourceLabel(selectedPlugin.builtin ? "builtin" : "installed")} />
          {selectedPlugin.harness && <SettingsRow title="Harness" control={<span className="duya-settings-value">{selectedPlugin.harness}</span>} />}
          {isLocalHarness && selectedPlugin.protocol && <SettingsRow title={t("Protocol", "协议")} control={<span className="duya-settings-value">{selectedPlugin.protocol}</span>} />}
          <SettingsRow title={t("Status", "状态")} control={stateLabel(selectedPlugin.enabled ? "enabled" : "disabled")} />
        </SettingsGroup>
      </SettingsSection>
      <SettingsSection title={t("Plug-in controls", "插件管理")}>
        <SettingsGroup>
          <SettingsRow title={<label htmlFor="duya-hub-enable">{t("Enable plug-in", "启用插件")}</label>}
            control={<Switch id="duya-hub-enable" checked={selectedPlugin.enabled}
              disabled={busy}
              onChange={() => { void changeEnabled(selectedPlugin); }} />} />
          {(selectedPlugin.view || isLocalHarness) && <SettingsRow title={t("Workbench", "工作台")}
            control={<Button disabled={busy || !isLaunchablePlugin(selectedPlugin)}
              onClick={showPlugin}>{isLocalHarness ? t("Open workbench", "打开工作台") : t("Open plug-in", "打开插件")}</Button>} />}
          {isLocalHarness && localHarnesses && <SettingsRow title={t("Remove", "移除")}
            control={confirmingUninstall ? <div className="duya-hub-dialog-actions">
              <Button disabled={uninstallingId !== undefined}
                onClick={() => { void confirmUninstallLocalHarness(selectedPlugin); }}>
                {t("Confirm uninstall", "确认卸载")}
              </Button>
              <Button disabled={uninstallingId !== undefined}
                onClick={() => setUninstallConfirmId(undefined)}>
                {t("Cancel", "取消")}
              </Button>
            </div> : <Button disabled={busy}
              onClick={() => setUninstallConfirmId(selectedPlugin.id)}>
              {t("Uninstall", "卸载")}
            </Button>} />}
        </SettingsGroup>
        {pluginError?.id === selectedPlugin.id && <p role="alert">{pluginError.message}</p>}
      </SettingsSection>
      {connected && remoteMcp && registeredPreset && registeredPreset === selectedPreset &&
        <SettingsSection title={t("Apps", "应用")}>
          <RemoteMcpSettings onlyPreset={registeredPreset} displayName={selectedPlugin.name ?? selectedPlugin.id} port={remoteMcp} zh={zh} revision={mcpRevision} onChanged={refreshMcp} />
        </SettingsSection>}
      {renderPluginAccess?.(selectedPlugin)}
    </SettingsLayout>;
  }

  if ((category === "apps" || category === "mcp") && selectedConnector && remoteMcp) return (
    <SettingsLayout title={selectedConnector.name ?? selectedConnector.id}>
      <Button className="duya-settings-nav-button duya-settings-back" onClick={close}>
        <Icon name="back" />{category === "apps" ? t("Back to apps", "返回应用") : t("Back to MCP", "返回 MCP")}
      </Button>
      <SettingsSection title={t("App connector", "应用连接器")}>
        <RemoteMcpSettings onlyPreset={selectedConnector.id} port={remoteMcp} zh={zh} revision={mcpRevision} onChanged={refreshMcp} />
      </SettingsSection>
    </SettingsLayout>
  );

  return <PluginHubList title={t("Plugin Hub", "插件中心")} controlsHidden={category === "marketplace" && marketDetail} toolbar={<>
    <PluginHubSearch label={category === "marketplace" ? t("Search the marketplace", "搜索插件市场") : category === "skills" ? t("Search skills", "搜索技能") : t("Search plug-ins, harnesses, MCP, skills…", "搜索插件、Harness、MCP、技能…")} value={query} onChange={setQuery} />
    {category === "marketplace" ? <Button className="duya-hub-primary" onClick={() => setMarketRevision(value => value + 1)}>
      <Icon name="refresh" size="sm" />{t("Refresh", "刷新")}</Button>
    : category === "mcp" || category === "apps" ? <Button className="duya-hub-primary" disabled={!connected || (category === "mcp" && !mcp && !mcpError)}
          onClick={() => setMcpRevision(value => value + 1)}>
        <Icon name="refresh" size="sm" />{t("Refresh", "刷新")}
      </Button> : localHarnesses && chooseDirectory && pluginCategory ? <Button className="duya-hub-primary"
        disabled={!connected || harnessInspecting}
        onClick={() => { void inspectLocalHarness(); }}>
        <Icon name="plus" size="sm" />{t("Install local Harness…", "安装本地 Harness…")}
      </Button> : null}
    {marketplace && <Button className="duya-hub-primary"
      onClick={() => setCategory(category === "marketplace" ? "plugins" : "marketplace")}>
      {category === "marketplace" ? t("Manage", "管理") : t("Browse Marketplace", "浏览市场")}
    </Button>}
  </>} filters={<>
    {category === "marketplace" ? <div ref={setMarketFilters} /> : <div className="duya-hub-filter-group" role="group" aria-label={t("Category", "分类")}>
      {category !== "apps" && <Menu placement="bottom-start" label={t("Filter by source", "按来源筛选")}
        triggerClassName="duya-hub-chip duya-hub-source" trigger={<><Icon name="computer" size="sm" />{selectedSource}<Icon name="chevronDown" size="sm" /></>}>
        {sourceOptions.map(({ key, label, selected, select }) => <MenuItem key={key} checked={selected} onClick={select}>{label}</MenuItem>)}
      </Menu>}
      {([
        ["plugins", t("Plug-ins", "插件")], ["harnesses", "Agent Harness"], ["apps", t("Apps", "应用")], ["mcp", "MCP"], ["skills", t("Skills", "技能")],
      ] as const).map(([key, label]) => <Button key={key} className="duya-hub-chip"
        data-contextual-tour-target={key === "mcp" ? "plugin-hub-mcp" : key === "skills" ? "plugin-hub-skills" : undefined}
        aria-pressed={category === key} onClick={() => setCategory(key)}>{label}</Button>)}
    </div>}
    <Menu label={activeFilters ? t("View options (filtered)", "视图选项（已筛选）") : t("View options", "视图选项")} icon="listFilter" placement="bottom-end">
      {pluginCategory && <>
        <MenuSubmenu label={t("Group by", "分组方式")} placement="left-start">
          <MenuItem checked={grouping === "source"} onClick={() => setGrouping("source")}>{t("Source", "来源")}</MenuItem>
          <MenuItem checked={grouping === "none"} onClick={() => setGrouping("none")}>{t("No grouping", "不分组")}</MenuItem>
        </MenuSubmenu>
        <MenuSubmenu label={t("Filter by status", "按状态筛选")} placement="left-start">
          {(["all", "enabled", "disabled"] as const).map(key => <MenuItem key={key} checked={status === key} onClick={() => setStatus(key)}>{stateLabel(key)}</MenuItem>)}
        </MenuSubmenu>
      </>}
      {category === "skills" ? <>
        <MenuSubmenu label={t("Group by", "分组方式")} placement="left-start">
          <MenuItem checked={skillsGroup === "source"} onClick={() => setSkillsGroup("source")}>{t("Source", "来源")}</MenuItem>
          <MenuItem checked={skillsGroup === "author"} onClick={() => setSkillsGroup("author")}>{t("Author", "作者")}</MenuItem>
        </MenuSubmenu>
        <MenuSubmenu label={t("Filter by", "筛选方式")} placement="left-start">
          {(["all", "personal", "workspace", "plugin"] as const).map(option =>
            <MenuItem key={option} checked={skillsScope === option} onClick={() => setSkillsScope(option)}>{skillSources[option]}</MenuItem>)}
        </MenuSubmenu>
        <MenuSubmenu label={t("Sort by", "排序方式")} placement="left-start">
          <MenuItem checked={skillsSort === "name"} onClick={() => setSkillsSort("name")}>{t("Name", "名称")}</MenuItem>
          <MenuItem checked={skillsSort === "author"} onClick={() => setSkillsSort("author")}>{t("Author", "作者")}</MenuItem>
        </MenuSubmenu>
        <MenuItem onClick={() => setSkillRevision(value => value + 1)}>{t("Refresh", "刷新")}</MenuItem>
      </> : sorting}
    </Menu>
  </>}>
    {!connected && <div className="duya-hub-connection">
      {connecting ? <span role="status">{t("Connecting to Kernel…", "正在连接 Kernel…")}</span>
        : <Button onClick={connect}>{t("Connect to Kernel", "连接 Kernel")}</Button>}
    </div>}
    {category === "marketplace" && marketplace && <Marketplace port={marketplace} zh={zh} query={query} order={order} filterMount={marketFilters}
      revision={marketRevision} canInstall={marketplaceCanInstall} onInstalled={refresh} onDetail={setMarketDetail}
      remoteMcp={connected ? remoteMcp : undefined} mcpNeedsConnection={remoteMcpNeedsConnection} mcpRevision={mcpRevision} onMcpChanged={refreshMcp} />}
    {pluginCategory && <>
      {category === "harnesses" && localHarnessManager && <details>
        <summary>{t("Advanced installation with native App approval", "高级安装与原生应用授权")}</summary>
        {localHarnessManager}
      </details>}
      {harnessError && !harnessInspection && <p className="duya-hub-empty" role="alert">{harnessError}</p>}
      {grouping === "source"
        ? [group("builtin", sourceLabel("builtin"), visiblePlugins.filter(item => item.builtin), pluginRow),
          group("installed", sourceLabel("installed"), visiblePlugins.filter(item => !item.builtin), pluginRow)]
        : group(category, category === "harnesses" ? "Agent Harness" : t("Available plug-ins", "可用插件"), visiblePlugins, pluginRow)}
      {!visiblePlugins.length && (refreshing ? noResults(t("Loading plug-ins…", "正在加载插件…"))
        : term || activeFilters ? noResults(category === "harnesses" ? t("No matching Agent Harnesses.", "没有符合条件的 Agent Harness。") : t("No matching plug-ins.", "没有符合条件的插件。"))
          : <PluginHubEmpty title={category === "harnesses" ? t("No Agent Harnesses yet", "还没有 Agent Harness") : t("No plug-ins yet", "还没有插件")}
            description={category === "harnesses" ? t("Add a plug-in that declares an Agent Harness to run it in Duya.", "添加声明了 Agent Harness 的插件，就可以在 Duya 中运行它。")
              : t("Browse the Marketplace for workbench extensions.", "可在插件市场查找工作台扩展。")}>
          </PluginHubEmpty>)}
    </>}
    {category === "apps" && connected && (mcpError
      ? <p role="alert">{t("Could not load apps. Try Refresh.", "无法加载应用，请刷新重试。")}</p>
      : !mcp ? noResults(t("Loading apps…", "正在加载应用…"))
      : !visibleConnectors.length && !visibleMcp.some(item => item.id.startsWith("duya-connection-"))
        ? noResults(remoteMcp ? t("Find apps in the Marketplace.", "在市场中查找应用。")
          : t("Connect an account in Desktop on this Kernel.", "请在连接此 Kernel 的桌面端连接账号。")) : null)}
    {category === "apps" && connected && group("accounts", t("Connected accounts", "已连接账号"),
      visibleMcp.filter(item => item.id.startsWith("duya-connection-") && item.mounted), item =>
        <PluginHubItem key={item.id} title={mcpName(item)} icon="plugin"
          status={t("Connected", "已连接")} label={t("Tools for ", "查看工具 ") + mcpName(item)}
          onDetails={() => setDetail({ type: "mcp", id: item.id })} />)}
    {(category === "mcp" || category === "apps") && connected && group("apps", t("App connectors", "应用连接器"), visibleConnectors, item =>
      <PluginHubItem key={item.id} title={item.name ?? item.id} status={connectorStatus(item.id)}
        image={officialMarketplaceIcon(`duya-official.${item.id}`)}
        label={t(`Manage ${item.name ?? item.id} connector`, `管理 ${item.name ?? item.id} 连接器`)}
        onDetails={() => setDetail({ type: "connector", id: item.id })} />)}
    {category === "mcp" && connected && (health === "failed" || health === "full" || health === "starting") &&
      <div className="duya-menu-section" role="status">
        {health === "starting" ? t("Starting CodeGraph…", "正在启动 CodeGraph…")
          : health === "full" ? t("CodeGraph index exceeds 512 MiB.", "CodeGraph 索引超过 512 MiB。")
            : t("CodeGraph failed to start. Check the runtime, bubblewrap and workspace size.",
              "CodeGraph 启动失败，请检查运行环境、bubblewrap 和项目大小。")}
        {health !== "starting" && <Button onClick={() => {
          setHealth("starting");
          void workspaceToolHealth?.(true).then(refreshMcp, () => setHealth("failed"));
        }}>{t("Retry", "重试")}</Button>}
      </div>}
    {category === "mcp" && connected && (mcpError
      ? <p className="duya-hub-empty" role="alert">{t("Couldn’t load mounted MCP servers. Try Refresh.", "无法读取已挂载的 MCP 服务器，请刷新重试。")}</p>
      : !mcp ? noResults(t("Loading mounted servers…", "正在读取已挂载的服务器…"))
        : !visibleMcp.length ? visibleConnectors.length ? null : term || (activeFilters && mcp.length > 0) ? noResults(t("No matching servers.", "没有符合条件的服务器。"))
          : <PluginHubEmpty title={t("Connect tools with MCP", "通过 MCP 接入工具")}
            description={t("Configured and mounted MCP servers will appear here.", "已配置和已挂载的 MCP 服务器会在这里显示。")}>
            <Button onClick={() => setDetail({ type: "mcp-help" })}>{t("How to configure", "如何配置")}</Button>
          </PluginHubEmpty>
          : group("mcp", t("MCP servers", "MCP 服务器"), visibleMcp, item => <PluginHubItem key={item.id} title={mcpName(item)} icon="kernel"
            status={mcpStatus(item)} description={item.mounted ? t(`${item.toolNames.length} tools`, `${item.toolNames.length} 个工具`) : undefined} label={t(`Details for ${mcpName(item)}`, `查看 ${mcpName(item)} 详情`)}
            onDetails={() => setDetail({ type: "mcp", id: item.id })} />))}
    {category === "skills" && connected && <>
      {showPluginSkills && (pluginSkillError ? <p role="alert">{t("Couldn’t read plug-in skills.", "无法读取插件自带的技能。")}</p>
        : [...pluginSkillGroups].sort(([a, first], [b, second]) => Number(Boolean(second[0]?.local)) - Number(Boolean(first[0]?.local)) || compare(a, b)).map(([owner, items]) =>
          group(`plugin-skills:${owner}`, owner, items, item => skillRow({ kind: "plugin", id: item.id, plugin: item.plugin, managed: item.enabled !== undefined }, item))))}
      {showPluginSkills && showWorkspaceSkills && term && !!pluginSkills?.length && !visiblePluginSkills.length &&
        noResults(t("No matching plug-in skills.", "没有符合条件的插件技能。"))}
      {showWorkspaceSkills && !!workspaces?.length && <label className="duya-hub-workspace">
        <span>{t("Workspace", "工作区")}</span>
        <Select value={workspace} onChange={event => { setWorkspaceSkills(undefined); setSkillError(false); setWorkspace(event.target.value); }}>
          <option value="">{t("Select a workspace", "选择工作区")}</option>
          {workspaces.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
        </Select>
      </label>}
      {showPluginSkills && !showWorkspaceSkills && !pluginSkillError && (!pluginSkills
        ? noResults(t("Loading plug-in skills…", "正在读取插件技能…"))
        : !visiblePluginSkills.length && (term
          ? noResults(t("No matching plug-in skills.", "没有符合条件的插件技能。"))
          : <PluginHubEmpty title={skillsScope === "plugin" ? t("No plug-in skills yet", "还没有插件技能") : t("No skills yet", "还没有技能")}
            description={skillsScope === "plugin" ? t("Skills provided by installed plug-ins will appear here.", "已安装插件自带的技能会在这里显示。") : t("Personal skills from ~/.agents/skills and installed plug-in skills appear here.", "这里显示 ~/.agents/skills 中的个人技能和已安装插件自带的技能。")}>
            <Button onClick={() => setDetail({ type: "skills-help" })}>{t("How to add", "如何添加")}</Button>
          </PluginHubEmpty>))}
      {showWorkspaceSkills && (!workspaces ? noResults(t("Loading workspaces…", "正在读取工作区…"))
        : !workspace ? (skillsScope === "workspace" || !pluginSkills?.length) && <PluginHubEmpty title={t("Give your agent reusable skills", "给 Agent 添加可复用的技能")}
          description={workspaces.length ? t("Choose a workspace above to browse its skills.", "选择上方工作区来查看技能。")
            : t("Open a workspace session to browse its skills.", "打开一个工作区会话来查看技能。")}>
          <Button onClick={() => setDetail({ type: "skills-help" })}>{t("How to add", "如何添加")}</Button>
        </PluginHubEmpty>
        : skillError ? <p role="alert">{t("Couldn’t read skills in this workspace.", "无法读取这个工作区的技能。")}</p>
              : !workspaceSkills ? noResults(t("Loading skills…", "正在读取技能…"))
                : !visibleSkills.length ? term ? noResults(t("No matching workspace skills.", "没有符合条件的工作区技能。"))
                  : <PluginHubEmpty title={t("No workspace skills yet", "还没有工作区技能")}
                    description={t("Add a SKILL.md under .agents/skills to make it discoverable in this workspace. Existing .duya/skills still work.", "在工作区的 .agents/skills 下放入 SKILL.md，即可在这里查看。已有的 .duya/skills 仍可使用。")}>
                    <Button onClick={() => setDetail({ type: "skills-help" })}>{t("How to add", "如何添加")}</Button>
                  </PluginHubEmpty>
                  : group("skills", t("Workspace skills", "工作区技能"), visibleSkills,
                    item => skillRow({ kind: "workspace", id: item.id, workspaceId: workspace }, item)))}
      {!selectedSkill && !selectedPluginSkill && skillActionError && <p role="alert">{skillActionError.message}</p>}
    </>}
    {selectedPluginSkill && renderSkillDetails({ kind: "plugin", id: selectedPluginSkill.id, plugin: selectedPluginSkill.plugin, managed: selectedPluginSkill.enabled !== undefined, name: selectedPluginSkill.name }, selectedPluginSkill)}
    {selectedSkill && renderSkillDetails({ kind: "workspace", id: selectedSkill.id, workspaceId: workspace }, selectedSkill)}
    {(detail?.type === "mcp-help" || detail?.type === "skills-help") && <Dialog
      title={detail.type === "mcp-help" ? t("Configure MCP", "配置 MCP") : t("Add a skill", "添加技能")} onClose={close}>
      {detail.type === "mcp-help" ? <>
        <p>{t("Add the server to mcp.json in the connected Kernel’s data directory. Start it through an MCP-enabled Duya host, then refresh this list.", "把服务器加入所连接 Kernel 数据目录中的 mcp.json，通过支持 MCP 的 Duya 宿主启动，再刷新列表。")}</p>
        <p>{t("Configured does not mean mounted or authorized for an agent.", "已配置不等于已挂载，也不代表 Agent 已获得调用权限。")}</p>
      </> : <>
        <p>{t("Create one folder per workspace skill under .agents/skills. Include a SKILL.md with its name, description and instructions. Existing .duya/skills are still supported.", "工作区技能推荐放在 .agents/skills 下，每个技能一个目录，里面的 SKILL.md 写名称、说明和使用指引。已有的 .duya/skills 仍然兼容。")}</p>
        <p>{t("Plug-in authors can declare their skills directory under assets.skillsDir in the manifest.", "插件作者可以在清单里通过 assets.skillsDir 声明技能目录。")}</p>
      </>}
      <div className="duya-hub-dialog-actions"><Button onClick={close}>{t("Close", "关闭")}</Button></div>
    </Dialog>}
    {selectedMcp && <Dialog title={mcpName(selectedMcp)} onClose={close} className="duya-connector-tools"
      leading={<span className="duya-hub-mark">
        {selectedMcpAccount?.preset === "github" ? <img src={officialMarketplaceIcon("duya-official.github")} alt="" /> : <Icon name="kernel" />}
      </span>}
      trailing={<IconButton icon="close" label={t("Close", "关闭")} onClick={close} />}>
      <p className="duya-connector-tool-status duya-settings-description">{mcpStatus(selectedMcp)}</p>
      {selectedMcp.id === "codegraph" && !selectedMcp.mounted && selectedMcp.enabled &&
        <p className="duya-settings-description">{t("Start a new Coding chat in a trusted folder. CodeGraph starts separately for each workspace.",
          "在受信任文件夹中新建 Coding 会话。CodeGraph 按工作区独立启动。")}</p>}
      {selectedMcp.toolNames.length > 0
        ? <McpToolList tools={selectedMcp.toolNames.map(name => liveTools.get(name) ?? { name })}
            github={selectedMcpAccount?.preset === "github"} readOnly={selectedMcpAccount?.preset === "github" && selectedMcpAccount.writeMode !== "read-write"} zh={zh} />
        : <p className="duya-settings-description">{t("No tools are currently available.", "当前没有可用工具。")}</p>}
    </Dialog>}
    {harnessInspection && <Dialog title={t("Trust & install local Harness", "信任并安装本地 Harness")}
      onClose={closeHarnessDialog} closeDisabled={harnessInstalling}>
      <p className="duya-settings-description">{t(
        "This runs local Node.js code. Only install code you trust. Installing the same ID replaces the previous version.",
        "此 Harness 会在本机运行 Node.js 代码。请只安装可信代码。安装相同标识符会替换原版本。",
      )}</p>
      {harnessInspection.description && <p className="duya-settings-description">{harnessInspection.description}</p>}
      <SettingsGroup>
        <SettingsRow title={t("Name", "名称")} control={<span className="duya-settings-value">{harnessInspection.name}</span>} />
        <SettingsRow title={t("Identifier", "标识符")} control={<span className="duya-settings-value">{harnessInspection.id}</span>} />
        <SettingsRow title={t("Version", "版本")} control={<span className="duya-settings-value">{harnessInspection.version}</span>} />
        <SettingsRow title="Harness" control={<span className="duya-settings-value">{harnessInspection.harnessName}</span>} />
        <SettingsRow title={t("Protocol", "协议")} control={<span className="duya-settings-value">{harnessInspection.protocolId}</span>} />
        <SettingsRow title={t("Entrypoint", "入口")} control={<code className="duya-settings-value">{[harnessInspection.entrypoint.program, ...harnessInspection.entrypoint.args].join(" ")}</code>} />
        <SettingsRow title="SHA-256" control={<code className="duya-settings-value">{harnessInspection.integrity}</code>} />
        {harnessInspection.workerCount > 0 && <SettingsRow title={t("Workers", "Worker 数量")} control={<span className="duya-settings-value">{harnessInspection.workerCount}</span>} />}
        {harnessInspection.requires?.models && harnessInspection.requires.models.length > 0 && <SettingsRow title={t("Model profiles", "模型配置")} control={<span className="duya-settings-value">{harnessInspection.requires.models.join(", ")}</span>} />}
        {harnessInspection.requires?.resources?.map(req => <SettingsRow key={req.resource} title={req.resource} description={req.reason} control={<span className="duya-settings-value">{req.actions.join(", ")}</span>} />)}
      </SettingsGroup>
      {harnessError && <p role="alert">{harnessError}</p>}
      <div className="duya-hub-dialog-actions">
        <Button disabled={harnessInstalling} onClick={closeHarnessDialog}>{t("Cancel", "取消")}</Button>
        <Button tone="primary" disabled={harnessInstalling} onClick={() => { void confirmInstallLocalHarness(); }}>
          {harnessInstalling ? t("Installing…", "正在安装…") : t("Trust & Install", "信任并安装")}
        </Button>
      </div>
    </Dialog>}
  </PluginHubList>;
}
