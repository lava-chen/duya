import { hostConnectorForPlugin } from "@duya/plugin";
import type { RemoteMcpPort } from "../mcp-connection-port";
import { RemoteMcpSettings } from "./remote-mcp-settings";
import React, { useEffect, useState, type ReactNode } from "react";
import { Button, Dialog, Icon, IconButton, Menu, MenuItem, MenuSubmenu, Select, Switch } from "@duya/ui/primitives";
import { PluginHubEmpty, PluginHubGroup, PluginHubItem, PluginHubList, PluginHubSearch } from "@duya/ui/shell";
import { pluginIconSrc, type McpInventory, type PluginItem, type PluginSkill } from "./configuration";
import type { MarketplacePort } from "@duya/plugin";
import { Marketplace } from "./marketplace";
import type { WorkspaceSkill, workspaceSkillInventory } from "./workspace-skills";

export const isLaunchablePlugin = (item: PluginItem) => item.enabled && Boolean(item.view);
const previewLimit = 5;
type Category = "plugins" | "harnesses" | "mcp" | "skills" | "marketplace";
type Scope = "all" | "builtin" | "installed";
type McpScope = "all" | "configured" | "mounted";
type SkillsScope = "all" | "plugin" | "workspace";
type Status = "all" | "enabled" | "disabled";
type Order = "asc" | "desc";
type Grouping = "source" | "none";
type Detail = { type: Category | "plugin-skill"; id: string } | { type: "add" | "mcp-help" | "skills-help" };

interface HubProps {
  initialCategory?: Exclude<Category, "marketplace">;
  marketplace?: MarketplacePort;
  remoteMcp?: RemoteMcpPort;
  marketplaceCanInstall?: boolean;
  zh: boolean;
  connected: boolean;
  connecting: boolean;
  refreshing: boolean;
  plugins: readonly PluginItem[];
  open(id: string): void;
  connect(): void;
  refresh(): void;
  toggle(id: string, enabled: boolean): Promise<void>;
  loadMcp?: () => Promise<McpInventory[]>;
  loadPluginSkills?: () => Promise<PluginSkill[]>;
  skills?: ReturnType<typeof workspaceSkillInventory>;
}

export function PluginHub({ zh, connected, connecting, refreshing, plugins, open, connect, refresh, toggle, loadMcp, skills, loadPluginSkills, marketplace, remoteMcp, marketplaceCanInstall = false, initialCategory = "plugins" }: HubProps) {
  const [category, setCategory] = useState<Category>(initialCategory);
  useEffect(() => {
    setCategory(initialCategory);
  }, [initialCategory]);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<Scope>("all");
  const [mcpScope, setMcpScope] = useState<McpScope>("all");
  const [skillsScope, setSkillsScope] = useState<SkillsScope>("all");
  const [status, setStatus] = useState<Status>("all");
  const [order, setOrder] = useState<Order>("asc");
  const [grouping, setGrouping] = useState<Grouping>("source");
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [detail, setDetail] = useState<Detail>();
  const [pending, setPending] = useState<string>();
  const [error, setError] = useState("");
  const [mcp, setMcp] = useState<McpInventory[]>();
  const [mcpError, setMcpError] = useState(false);
  const [mcpRevision, setMcpRevision] = useState(0);
  const [pluginSkills, setPluginSkills] = useState<PluginSkill[]>();
  const [pluginSkillError, setPluginSkillError] = useState(false);
  const [workspaces, setWorkspaces] = useState<Awaited<ReturnType<NonNullable<HubProps["skills"]>["workspaces"]>>>();
  const [workspace, setWorkspace] = useState("");
  const [workspaceSkills, setWorkspaceSkills] = useState<WorkspaceSkill[]>();
  const [skillError, setSkillError] = useState(false);
  const [skillRevision, setSkillRevision] = useState(0);
  const [marketRevision, setMarketRevision] = useState(0);
  useEffect(() => { if (!marketplace && category === "marketplace") setCategory("plugins"); }, [marketplace, category]);
  const pluginCategory = category === "plugins" || category === "harnesses";
  const t = (en: string, cn: string) => zh ? cn : en;

  useEffect(() => {
    if (category !== "mcp" || !loadMcp) return;
    let alive = true;
    setMcp(undefined);
    setMcpError(false);
    void loadMcp().then(items => { if (alive) setMcp(items); }, () => { if (alive) setMcpError(true); });
    return () => { alive = false; };
  }, [category, loadMcp, mcpRevision]);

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
    all: sourceLabel("all"), plugin: t("Plug-in skills", "插件技能"), workspace: t("Workspace skills", "工作区技能"),
  };
  const sourceOptions = category === "mcp"
    ? (["all", "configured", "mounted"] as const).map(key => ({ key, label: mcpSources[key], selected: key === mcpScope, select: () => setMcpScope(key) }))
    : category === "skills"
      ? (["all", "plugin", "workspace"] as const).map(key => ({ key, label: skillSources[key], selected: key === skillsScope, select: () => setSkillsScope(key) }))
      : (["all", "builtin", "installed"] as const).map(key => ({ key, label: sourceLabel(key), selected: key === scope, select: () => setScope(key) }));
  const selectedSource = sourceOptions.find(option => option.selected)?.label ?? sourceLabel("all");
  const activeFilters = pluginCategory ? scope !== "all" || status !== "all" : category === "mcp" ? mcpScope !== "all" : skillsScope !== "all";
  const showPluginSkills = skillsScope !== "workspace";
  const showWorkspaceSkills = skillsScope !== "plugin";
  const visiblePlugins = plugins.filter(item => (category !== "harnesses" || !!item.harness) && matches(item.name, item.description, item.id, item.harness)
    && (scope === "all" || Boolean(item.builtin) === (scope === "builtin"))
    && (status === "all" || item.enabled === (status === "enabled"))).sort((a, b) => compare(a.name, b.name));
  const visibleMcp = (connected ? mcp ?? [] : []).filter(item => matches(item.id)
    && (mcpScope === "all" || (mcpScope === "configured" ? item.enabled !== undefined : item.mounted))).sort((a, b) => compare(a.id, b.id));
  const visibleSkills = (workspaceSkills ?? []).filter(item => matches(item.name, item.description)).sort((a, b) => compare(a.name, b.name));
  const selectedSkill = detail?.type === "skills" ? workspaceSkills?.find(item => item.id === detail.id) : undefined;
  const selectedPluginSkill = detail?.type === "plugin-skill" ? pluginSkills?.find(item => item.id === detail.id) : undefined;
  const visiblePluginSkills = (pluginSkills ?? []).filter(item => matches(item.name, item.description, item.plugin)).sort((a, b) => compare(a.name, b.name));
  const connectorRev = marketRevision;
  const selectedPlugin = detail?.type === "plugins" ? plugins.find(item => item.id === detail.id) : undefined;
  const selectedMcp = detail?.type === "mcp" ? mcp?.find(item => item.id === detail.id) : undefined;
  const mcpStatus = (item: McpInventory) => item.mounted ? t("Mounted", "已挂载") : item.enabled === false ? t("Disabled", "已停用") : t("Configured · not mounted", "已配置 · 未挂载");
  const close = () => { setDetail(undefined); setError(""); };
  const changeEnabled = async (item: PluginItem) => {
    setError("");
    setPending(item.id);
    try { await toggle(item.id, !item.enabled); }
    catch { setError(t("Couldn’t change the plug-in. Try again.", "未能更改插件状态，请重试。")); }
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
    status={!item.enabled ? stateLabel("disabled") : undefined} image={pluginIconSrc(item.iconData)} label={t(`Details for ${item.name}`, `查看 ${item.name} 详情`)}
    onDetails={() => setDetail({ type: "plugins", id: item.id })}
    actions={[undefined, undefined, isLaunchablePlugin(item) && <IconButton icon="forward" label={t(`Open ${item.name}`, `打开 ${item.name}`)}
      disabled={!connected} onClick={() => open(item.id)} />]} />;
  const noResults = (text: string) => <p className="duya-hub-empty" role="status">{text}</p>;
  const sorting = <MenuSubmenu label={t("Sort by", "排序方式")} placement="left-start">
    <MenuItem checked={order === "asc"} onClick={() => setOrder("asc")}>{t("Name A–Z", "名称升序")}</MenuItem>
    <MenuItem checked={order === "desc"} onClick={() => setOrder("desc")}>{t("Name Z–A", "名称降序")}</MenuItem>
  </MenuSubmenu>;

  return <PluginHubList title={t("Plugin Hub", "插件中心")} toolbar={<>
    <PluginHubSearch label={category === "marketplace" ? t("Search the marketplace", "搜索插件市场") : t("Search plug-ins, harnesses, MCP, skills…", "搜索插件、Harness、MCP、技能…")} value={query} onChange={setQuery} />
    {category === "marketplace" ? <Button className="duya-hub-primary" onClick={() => setMarketRevision(value => value + 1)}>
      <Icon name="refresh" size="sm" />{t("Refresh", "刷新")}</Button>
    : pluginCategory
      ? <Button className="duya-hub-primary" onClick={() => setDetail({ type: "add" })}><Icon name="plus" size="sm" />{t("Add plug-in", "添加插件")}</Button>
      : <Button className="duya-hub-primary" disabled={!connected || (category === "mcp" && !mcp && !mcpError)}
          onClick={() => category === "mcp" ? setMcpRevision(value => value + 1) : setSkillRevision(value => value + 1)}>
        <Icon name="refresh" size="sm" />{t("Refresh", "刷新")}
      </Button>}
    {marketplace && <Button className="duya-hub-primary"
      onClick={() => setCategory(category === "marketplace" ? "plugins" : "marketplace")}>
      {category === "marketplace" ? t("Manage", "管理") : t("Browse Marketplace", "浏览市场")}
    </Button>}
  </>} filters={<>
    <div className="duya-hub-filter-group" role="group" aria-label={t("Category", "分类")}>
      <Menu placement="bottom-start" label={t("Filter by source", "按来源筛选")}
        triggerClassName="duya-hub-chip duya-hub-source" trigger={<><Icon name="computer" size="sm" />{selectedSource}<Icon name="chevronDown" size="sm" /></>}>
        {sourceOptions.map(({ key, label, selected, select }) => <MenuItem key={key} checked={selected} onClick={select}>{label}</MenuItem>)}
      </Menu>
      {([
        ["plugins", t("Plug-ins", "插件")], ["harnesses", "Agent Harness"], ["mcp", "MCP"], ["skills", t("Skills", "技能")],
      ] as const).map(([key, label]) => <Button key={key} className="duya-hub-chip" aria-pressed={category === key} onClick={() => setCategory(key)}>{label}</Button>)}
    </div>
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
      {sorting}
    </Menu>
  </>}>
    {!connected && <div className="duya-hub-connection">
      {connecting ? <span role="status">{t("Connecting to Kernel…", "正在连接 Kernel…")}</span>
        : <Button onClick={connect}>{t("Connect to Kernel", "连接 Kernel")}</Button>}
    </div>}
    {category === "marketplace" && marketplace && <Marketplace port={marketplace} zh={zh} query={query} order={order}
      revision={marketRevision} canInstall={marketplaceCanInstall} onInstalled={refresh} remoteMcp={remoteMcp} />}
    {pluginCategory && <>
      {grouping === "source"
        ? [group("builtin", sourceLabel("builtin"), visiblePlugins.filter(item => item.builtin), pluginRow),
          group("installed", sourceLabel("installed"), visiblePlugins.filter(item => !item.builtin), pluginRow)]
        : group(category, category === "harnesses" ? "Agent Harness" : t("Available plug-ins", "可用插件"), visiblePlugins, pluginRow)}
      {!visiblePlugins.length && (refreshing ? noResults(t("Loading plug-ins…", "正在加载插件…"))
        : term || activeFilters ? noResults(category === "harnesses" ? t("No matching Agent Harnesses.", "没有符合条件的 Agent Harness。") : t("No matching plug-ins.", "没有符合条件的插件。"))
          : <PluginHubEmpty title={category === "harnesses" ? t("No Agent Harnesses yet", "还没有 Agent Harness") : t("No plug-ins yet", "还没有插件")}
            description={category === "harnesses" ? t("Add a plug-in that declares an Agent Harness to run it in Duya.", "添加声明了 Agent Harness 的插件，就可以在 Duya 中运行它。")
              : t("Add a local plug-in to extend the workbench.", "添加本地插件，为工作台扩展能力。")}>
            <Button onClick={() => setDetail({ type: "add" })}>{t("How to add", "如何添加")}</Button>
          </PluginHubEmpty>)}
    </>}
    {category === "mcp" && connected && (mcpError
      ? <p className="duya-hub-empty" role="alert">{t("Couldn’t load mounted MCP servers. Try Refresh.", "无法读取已挂载的 MCP 服务器，请刷新重试。")}</p>
      : !mcp ? noResults(t("Loading mounted servers…", "正在读取已挂载的服务器…"))
        : !visibleMcp.length ? term || (activeFilters && mcp.length > 0) ? noResults(t("No matching servers.", "没有符合条件的服务器。"))
          : <PluginHubEmpty title={t("Connect tools with MCP", "通过 MCP 接入工具")}
            description={t("Configured and mounted MCP servers will appear here.", "已配置和已挂载的 MCP 服务器会在这里显示。")}>
            <Button onClick={() => setDetail({ type: "mcp-help" })}>{t("How to configure", "如何配置")}</Button>
          </PluginHubEmpty>
          : group("mcp", t("MCP servers", "MCP 服务器"), visibleMcp, item => <PluginHubItem key={item.id} title={item.id} icon="kernel"
            status={mcpStatus(item)} description={item.mounted ? t(`${item.toolNames.length} tools`, `${item.toolNames.length} 个工具`) : undefined} label={t(`Details for ${item.id}`, `查看 ${item.id} 详情`)}
            onDetails={() => setDetail({ type: "mcp", id: item.id })} />))}
    {category === "skills" && connected && <>
      {showPluginSkills && (pluginSkillError ? <p role="alert">{t("Couldn’t read plug-in skills.", "无法读取插件自带的技能。")}</p>
        : group("plugin-skills", t("Plug-in skills", "插件技能"), visiblePluginSkills, item => <PluginHubItem key={item.id}
          title={item.name} description={item.description} status={item.plugin} icon="files" label={t(`Details for ${item.name}`, `查看 ${item.name} 详情`)}
          onDetails={() => setDetail({ type: "plugin-skill", id: item.id })} />))}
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
          : <PluginHubEmpty title={t("No plug-in skills yet", "还没有插件技能")}
            description={t("Skills provided by installed plug-ins will appear here.", "已安装插件自带的技能会在这里显示。")}>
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
                    description={t("Add a SKILL.md under .duya/skills to make it discoverable in this workspace.", "在工作区的 .duya/skills 下放入 SKILL.md，就能在这里查看。")}>
                    <Button onClick={() => setDetail({ type: "skills-help" })}>{t("How to add", "如何添加")}</Button>
                  </PluginHubEmpty>
                  : group("skills", t("Workspace skills", "工作区技能"), visibleSkills, item => <PluginHubItem key={item.id} title={item.name}
                    description={item.description} icon="files" label={t(`Details for ${item.name}`, `查看 ${item.name} 详情`)}
                    onDetails={() => setDetail({ type: "skills", id: item.id })} />))}
    </>}
    {selectedPluginSkill && <Dialog title={selectedPluginSkill.name} onClose={close}>
      {selectedPluginSkill.description && <p>{selectedPluginSkill.description}</p>}
      <dl className="duya-hub-metadata"><dt>{t("Plug-in", "插件")}</dt><dd>{selectedPluginSkill.plugin}</dd></dl>
      <div className="duya-hub-dialog-actions"><Button onClick={close}>{t("Close", "关闭")}</Button></div>
    </Dialog>}
    {selectedSkill && <Dialog title={selectedSkill.name} onClose={close}>
      {selectedSkill.description && <p>{selectedSkill.description}</p>}
      <dl className="duya-hub-metadata"><dt>{t("Workspace file", "工作区文件")}</dt><dd>{selectedSkill.id}</dd></dl>
      <div className="duya-hub-dialog-actions"><Button onClick={close}>{t("Close", "关闭")}</Button></div>
    </Dialog>}
    {(detail?.type === "mcp-help" || detail?.type === "skills-help") && <Dialog
      title={detail.type === "mcp-help" ? t("Configure MCP", "配置 MCP") : t("Add a skill", "添加技能")} onClose={close}>
      {detail.type === "mcp-help" ? <>
        <p>{t("Add the server to mcp.json in the connected Kernel’s data directory. Start it through an MCP-enabled Duya host, then refresh this list.", "把服务器加入所连接 Kernel 数据目录中的 mcp.json，通过支持 MCP 的 Duya 宿主启动，再刷新列表。")}</p>
        <p>{t("Configured does not mean mounted or authorized for an agent.", "已配置不等于已挂载，也不代表 Agent 已获得调用权限。")}</p>
      </> : <>
        <p>{t("For a workspace skill, create one folder per skill under .duya/skills, and include a SKILL.md with its name, description and instructions.", "工作区技能放在 .duya/skills 下，每个技能一个目录，里面的 SKILL.md 写名称、说明和使用指引。")}</p>
        <p>{t("Plug-in authors can declare their skills directory under assets.skillsDir in the manifest.", "插件作者可以在清单里通过 assets.skillsDir 声明技能目录。")}</p>
      </>}
      <div className="duya-hub-dialog-actions"><Button onClick={close}>{t("Close", "关闭")}</Button></div>
    </Dialog>}
    {detail?.type === "add" && <Dialog title={t("Add a local plug-in", "添加本地插件")} onClose={close}>
      <p>{t("Place the plug-in folder (with its duya-plugin.json) in the connected Kernel’s plugins directory. Then refresh this list.", "将包含 duya-plugin.json 的插件目录放进所连接 Kernel 的 plugins 目录，再刷新列表。")}</p>
      <div className="duya-hub-dialog-actions"><Button onClick={close}>{t("Close", "关闭")}</Button>
        <Button className="duya-hub-primary" disabled={refreshing} onClick={() => { close(); if (connected) refresh(); else connect(); }}>
          {connected ? t("Refresh plug-ins", "刷新插件") : t("Connect to Kernel", "连接 Kernel")}
        </Button>
      </div>
    </Dialog>}
    {selectedPlugin && <Dialog title={selectedPlugin.name} onClose={close}>
      {selectedPlugin.description && <p>{selectedPlugin.description}</p>}
      {selectedPlugin.enabled && remoteMcp && hostConnectorForPlugin(selectedPlugin.id) && <RemoteMcpSettings
        key={selectedPlugin.id} onlyPreset={hostConnectorForPlugin(selectedPlugin.id)!} zh={zh} port={remoteMcp}
        revision={connectorRev} onChanged={refresh} />}
      <dl className="duya-hub-metadata">
        <dt>{t("Identifier", "标识符")}</dt><dd>{selectedPlugin.id}</dd>
        <dt>{t("Source", "来源")}</dt><dd>{sourceLabel(selectedPlugin.builtin ? "builtin" : "installed")}</dd>
        <dt>{t("Status", "状态")}</dt><dd>{stateLabel(selectedPlugin.enabled ? "enabled" : "disabled")}</dd>
        {selectedPlugin.harness && <><dt>Agent Harness</dt><dd>{selectedPlugin.harness}</dd></>}
        {(!selectedPlugin.view && selectedPlugin.enabled) && <><dt>{t("View", "界面")}</dt><dd>{t("No workbench view", "未提供工作台界面")}</dd></>}
        <dt><label htmlFor="duya-hub-enable">{t("Enable plug-in", "启用插件")}</label></dt>
        <dd><Switch id="duya-hub-enable" checked={selectedPlugin.enabled} disabled={!connected || refreshing || pending !== undefined}
          onChange={() => { void changeEnabled(selectedPlugin); }} /></dd>
      </dl>
      {error && <p role="alert">{error}</p>}
      <div className="duya-hub-dialog-actions"><Button onClick={close}>{t("Close", "关闭")}</Button>
        {isLaunchablePlugin(selectedPlugin) && <Button className="duya-hub-primary" disabled={!connected || refreshing || pending !== undefined}
          onClick={() => open(selectedPlugin.id)}>{t("Open plug-in", "打开插件")}</Button>}
      </div>
    </Dialog>}
    {selectedMcp && <Dialog title={selectedMcp.id} onClose={close}>
      <dl className="duya-hub-metadata">
        <dt>{t("Status", "状态")}</dt><dd>{mcpStatus(selectedMcp)}</dd>
        {selectedMcp.mounted && <><dt>{t("Discovered tools", "已发现工具")}</dt><dd>{selectedMcp.toolNames.length}</dd></>}
      </dl>
      {selectedMcp.toolNames.length > 0 && <ul aria-label={t("Tools", "工具")}>{selectedMcp.toolNames.map((name, i) => <li key={`${name}:${i}`}>{name}</li>)}</ul>}
      <div className="duya-hub-dialog-actions"><Button onClick={close}>{t("Close", "关闭")}</Button></div>
    </Dialog>}
  </PluginHubList>;
}
