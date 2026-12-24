import React, { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { hostConnectorForPlugin, type MarketplaceListing, type MarketplacePort, type MarketplaceSkill, type MarketplaceSkillPage } from "@duya/plugin";
import { MarkdownView } from "@duya/ui/agent";
import { Button, Icon, Menu, MenuItem, MenuSeparator } from "@duya/ui/primitives";
import { SettingsSection } from "@duya/ui/settings";
import { officialMarketplaceIcon } from "./marketplace-icons";
import type { RemoteMcpPort } from "./mcp-connection-port";
import { SkillDetails, SkillRow } from "./skill-hub";
import { RemoteMcpSettings } from "./remote-mcp-settings";
import { PluginHubEmpty, PluginHubGroup, PluginHubItem } from "@duya/ui/shell";

type Props = {
  port: MarketplacePort;
  zh: boolean;
  query: string;
  order: "asc" | "desc";
  revision: number;
  filterMount: HTMLDivElement | null;
  canInstall: boolean;
  onInstalled(): void;
  onDetail(open: boolean): void;
  remoteMcp?: RemoteMcpPort;
  mcpNeedsConnection?: boolean;
  mcpRevision: number;
  onMcpChanged(): void;
};

const groups = {
  harness: ["harness"],
  appearance: ["ui", "theme"],
  capabilities: ["skill", "mcp", "provider"],
} as const;
type Group = keyof typeof groups;
type Facet = "all" | Group;
type Contribution = (typeof groups)[Group][number];
type Catalog = { port: MarketplacePort; revision: number; retry: number; items: MarketplaceListing[] };

function listedContributions(item: MarketplaceListing): ReadonlySet<Contribution> {
  if (item.contributions) return new Set(item.contributions);
  return new Set(item.kind === "skill-pack" ? ["skill"] : item.kind === "sandbox-view" ? ["ui"] : item.kind === "connector" ? ["mcp"] : []);
}

function MarketplaceSkills({ port, item, zh }: { port: MarketplacePort; item: MarketplaceListing; zh: boolean }) {
  const t = (en: string, cn: string) => zh ? cn : en;
  const [selection, setSelection] = useState<MarketplaceSkill>();
  const [page, setPage] = useState<MarketplaceSkillPage>();
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const { id, version } = item;
  const supported = Boolean(port.listSkills && port.readSkill && item.availability === "installable");
  useEffect(() => {
    if (!supported) return;
    let active = true;
    setLoading(true);
    setFailed(false);
    void Promise.resolve().then(() => port.listSkills!(id, version, offset)).then(
      result => { if (active) setPage(previous => ({
        total: result.total, items: [...(previous?.items.slice(0, offset) ?? []), ...result.items],
      })); },
      () => { if (active) setFailed(true); },
    ).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [id, version, port, offset, retry, supported]);
  if (supported && page?.total === 0) return null;
  const remaining = page ? Math.max(0, page.total - page.items.length) : 0;
  return <div className="duya-market-skill-list">
    {supported && !loading && failed ? <>
      <p role="alert">{t("Preview could not be verified.", "暂无法验证预览。")}</p>
      <Button onClick={() => { setLoading(true); setRetry(value => value + 1); }}>{t("Retry preview", "重试预览")}</Button>
    </> : page?.items.length ? <PluginHubGroup title={t("Skills", "技能")} count={page.total}>
      {page.items.map(skill => <SkillRow key={skill.key} skill={skill} t={t} openDetails={() => setSelection(skill)} />)}
    </PluginHubGroup> : <SettingsSection title={t("Skills", "技能")}>
      {!supported && <p className="duya-settings-description">{t("Skill previews are unavailable for this release.", "此版本暂不支持技能预览。")}</p>}
    </SettingsSection>}
    {supported && loading && <p role="status">{t("Loading skills…", "正在读取技能…")}</p>}
    {supported && !loading && !failed && remaining > 0 && <Button className="duya-hub-more"
      onClick={() => { setLoading(true); setOffset(page!.items.length); }}>
      {t(`Show more (${remaining})`, `查看更多（还剩 ${remaining} 项）`)}</Button>}
    {selection && supported && <SkillDetails key={selection.key} skill={{
      name: selection.name, description: selection.description,
      controls: { readMarkdown: () => port.readSkill!(id, version, selection.key) },
    }} t={t} preview close={() => setSelection(undefined)} error={undefined} busy={false} run={action => { void action(); }}
      changeEnabled={() => {}} onUninstall={() => {}} />}
  </div>;
}

function errorText(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message.slice(0, 500) : fallback;
}

export function Marketplace({ port, zh, query, order, revision, filterMount, canInstall, onInstalled, onDetail, remoteMcp, mcpNeedsConnection, mcpRevision, onMcpChanged }: Props) {
  const t = (en: string, cn: string) => zh ? cn : en;
  const facets: Record<Facet, string> = {
    all: t("All", "全部"), harness: "Harness", appearance: t("Appearance", "外观"), capabilities: t("Capabilities", "能力"),
  };
  const contributionLabel: Record<Contribution, string> = {
    harness: t("Agent harness", "Agent 运行框架"),
    ui: t("Workbench UI", "工作台界面"),
    theme: t("Theme", "主题"),
    skill: t("Skills", "技能"),
    mcp: "MCP",
    provider: t("Resource provider", "资源提供器"),
  };
  const groupKeys = Object.keys(groups) as Group[];
  const [catalog, setCatalog] = useState<Catalog>();
  const [loadError, setLoadError] = useState<{ port: MarketplacePort; revision: number; retry: number; message: string }>();
  const [installError, setInstallError] = useState("");
  const [selected, setSelected] = useState<{ port: MarketplacePort; id: string; version: string }>();
  const [facet, setFacet] = useState<Facet>("all");
  const [connectingRelease, setConnectingRelease] = useState<string>();
  const [accountRevision, setAccountRevision] = useState(0);
  const [pending, setPending] = useState(false);
  const [retry, setRetry] = useState(0);
  const installing = useRef(false);
  const activeRequest = useRef<MarketplacePort | null>(null);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const opener = useRef<HTMLElement>(null);
  const facetGroup = useRef<HTMLDivElement>(null);
  const titleId = useId();

  const items = catalog?.port === port ? catalog.items : undefined;
  const error = loadError?.port === port && loadError.revision === revision && loadError.retry === retry ? loadError.message : undefined;
  const current = catalog?.port === port && catalog.revision === revision && catalog.retry === retry && error === undefined;
  const detail = selected?.port === port
    ? items?.find(item => item.id === selected.id && item.version === selected.version)
    : undefined;
  const detailKey = detail && `${detail.id}@${detail.version}`;

  useEffect(() => {
    let active = true;
    activeRequest.current = port;
    setLoadError(undefined);
    void Promise.resolve().then(() => port.list()).then(
      result => { if (active) setCatalog({ port, revision, retry, items: result }); },
      cause => { if (active) setLoadError({ port, revision, retry, message: errorText(cause, "") }); },
    );
    return () => { active = false; activeRequest.current = null; };
  }, [port, revision, retry]);

  useEffect(() => {
    onDetail(Boolean(detailKey));
    return () => onDetail(false);
  }, [detailKey, onDetail]);

  useEffect(() => {
    if (detailKey) detailHeading.current?.focus();
    else if (opener.current) {
      if (opener.current.isConnected) opener.current.focus();
      else facetGroup.current?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')?.focus();
      opener.current = null;
    }
  }, [detailKey]);

  useEffect(() => {
    if (selected && (selected.port !== port || (current && !detail))) {
      setSelected(undefined);
      setInstallError("");
    }
  }, [port, current, detail, selected]);

  const term = query.trim().toLocaleLowerCase();
  const visible = items?.filter(item => {
    const contributions = listedContributions(item);
    return (facet === "all" || groups[facet].some(tag => contributions.has(tag))) &&
      [item.name, item.id, item.description, item.publisher, item.category,
        ...Array.from(contributions, tag => contributionLabel[tag])].some(value => value?.toLocaleLowerCase().includes(term));
  }).sort((a, b) => (order === "asc" ? 1 : -1) * a.name.localeCompare(b.name, zh ? "zh" : "en", { numeric: true }));
  const installed = (item: MarketplaceListing) => item.installedVersion === item.version;
  const connectorUpgrade = (item: MarketplaceListing) => item.kind === "connector" && Boolean(item.installedVersion) &&
    (item.canUpdateConnector === true || (item.id === "duya-official.github" && item.installedVersion === "0.1.0" && item.version === "0.2.0"));
  const versionConflict = (item: MarketplaceListing) => Boolean(item.installedVersion) && !installed(item) && !connectorUpgrade(item);
  const needsMigration = (item: MarketplaceListing) => item.kind === "legacy" || item.availability === "migration-required";
  const statusLabel = (item: MarketplaceListing) => installed(item) ? t("Installed", "已安装")
    : needsMigration(item) ? t("Migration required", "待迁移")
      : versionConflict(item) ? t("Different version installed", "已安装其他版本")
        : !canInstall ? t("Browse only", "可浏览")
          : connectorUpgrade(item) ? t("Update available", "可更新") : t("Available", "可安装");
  const kindLabel = (item: MarketplaceListing) => item.kind === "skill-pack" ? t("Skill pack", "技能包")
    : item.kind === "sandbox-view" ? t("Sandboxed view", "沙盒界面") : item.kind === "connector" ? t("Connector", "连接器") : t("Legacy plug-in", "旧格式插件");

  const connector = detail?.kind === "connector" ? hostConnectorForPlugin(detail.id, detail.publisher) : undefined;

  async function install(item: MarketplaceListing, authorizeAfter = false) {
    if (!current || !canInstall || installing.current || needsMigration(item) || installed(item) || versionConflict(item)) return;
    installing.current = true;
    setPending(true);
    setInstallError("");
    try {
      await port.install(item.id, item.version);
      if (activeRequest.current !== port) return;
      setCatalog(previous => previous?.port === port ? {
        ...previous,
        items: previous.items.map(entry => entry.id === item.id && entry.version === item.version ? {
          ...entry, installedVersion: item.version,
        } : entry),
      } : previous);
      setConnectingRelease(undefined);
      onInstalled();
      if (authorizeAfter) {
        onMcpChanged();
        setInstallConnector(item.id + "@" + item.version);
      }
    } catch (cause) {
      if (activeRequest.current === port) setInstallError(errorText(cause, t("Could not install the plug-in.", "无法安装插件。")));
    } finally {
      installing.current = false;
      setPending(false);
    }
  }

  const [installConnector, setInstallConnector] = useState<string>();
  const detailContributions = detail && listedContributions(detail);
  // Only a known host-owned connector may open account settings. Catalog text is never a connection target.
  const app = detail && (detail.kind === "connector" || detail.id === "duya-official.github") ? hostConnectorForPlugin(detail.id, detail.publisher) : undefined;
  const detailIcon = detail && officialMarketplaceIcon(detail.id);
  const readmeBody = detail?.readme?.trim();
  const firstLineEnd = readmeBody?.indexOf("\n") ?? -1;
  const intro = firstLineEnd >= 0 && readmeBody?.slice(0, firstLineEnd).trim() === `# ${detail?.name}`
    ? readmeBody.slice(firstLineEnd + 1).trim() : readmeBody;
  return <>
    {filterMount && createPortal(
      <div className="duya-hub-filter-group" ref={facetGroup} hidden={Boolean(detail)} role="group" aria-label={t("Marketplace contributions", "插件市场贡献筛选")}>
        <Menu placement="bottom-start" label={t("Marketplace source", "市场源")}
          triggerClassName="duya-hub-chip duya-hub-source"
          trigger={<><Icon name="plugin" size="sm" />{t("Duya official", "Duya 官方市场")}<Icon name="chevronDown" size="sm" /></>}>
          <MenuItem checked>{t("Duya official Marketplace", "Duya 官方市场")}</MenuItem>
          <MenuSeparator />
          <MenuItem disabled>{t("Add a marketplace (coming later)", "添加市场（暂未开放）")}</MenuItem>
        </Menu>
        {(["all", ...groupKeys] as const).map(key => <Button key={key} className="duya-hub-chip"
          aria-pressed={facet === key} onClick={() => setFacet(key)}>
          {facets[key]}
        </Button>)}
      </div>, filterMount)}
    <div hidden={Boolean(detail)}>
      <div className="duya-hub-market-results">
        {error !== undefined ? <PluginHubEmpty title={t("Marketplace unavailable", "插件市场暂不可用")}
          description={t("The catalog could not be loaded.", "未能加载市场目录。")}>
          <p role="alert">{error || t("Try again in a moment.", "请稍后重试。")}</p>
          <Button onClick={() => setRetry(value => value + 1)}>{t("Retry", "重试")}</Button>
        </PluginHubEmpty> : !visible ? <p className="duya-hub-empty" role="status">{t("Loading marketplace…", "正在加载插件市场…")}</p>
          : !visible.length ? <PluginHubEmpty
            title={term || facet !== "all" ? t("No matching plug-ins", "没有符合条件的插件")
              : t("No releases in the catalog", "目录暂无已发布插件")}
            description={term || facet !== "all" ? t("Try a different search or contribution filter.", "试试其他搜索词或贡献筛选。")
              : t("Published releases will appear here.", "发布后会在这里显示。")} />
          : <PluginHubGroup title={t("Marketplace", "插件市场")} count={visible.length}>
            {visible.map(item => <PluginHubItem key={`${item.id}@${item.version}`} title={item.name} description={item.description}
              status={statusLabel(item)} image={officialMarketplaceIcon(item.id)}
              icon={item.id === "duya-official.theme-presets" ? "appearance" : "plugin"}
              label={t(`Details for ${item.name}`, `查看 ${item.name} 详情`)}
              onDetails={() => {
                if (pending) return;
                opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
                setInstallError("");
                setSelected({ port, id: item.id, version: item.version });
              }} />)}
          </PluginHubGroup>}
      </div>
    </div>
    {detail && <section className="duya-market-detail" aria-labelledby={titleId}>
      <Button className="duya-settings-nav-button duya-settings-back" disabled={pending}
        onClick={() => { setSelected(undefined); setInstallError(""); setInstallConnector(undefined); }}>
        <Icon name="back" />{t("Back to Marketplace", "返回插件市场")}
      </Button>
      <header className="duya-market-hero">
        <span className="duya-hub-mark" aria-hidden="true">{detailIcon ? <img src={detailIcon} alt="" /> : <Icon name="plugin" />}</span>
        <div className="duya-market-hero-copy">
          <h2 id={titleId} ref={detailHeading} tabIndex={-1}>{detail.name}</h2>
          <p>{t(`By ${detail.publisher}`, `由 ${detail.publisher} 发布`)}{detail.description && <> · {detail.description}</>}</p>
        </div>
        {!needsMigration(detail) && (canInstall || installed(detail) || versionConflict(detail)) && <Button className="duya-hub-primary"
          disabled={!current || pending || !canInstall || installed(detail) || versionConflict(detail)}
          onClick={() => {
            if (app && remoteMcp && !detail.canUpdateConnector) setInstallConnector(detailKey);
            else void install(detail, Boolean(app && remoteMcp && detail.canUpdateConnector));
          }}>
          {!pending && !installed(detail) && !versionConflict(detail) && <Icon name="plus" size="sm" />}
          {pending ? t("Installing…", "安装中…") : installed(detail) ? t("Installed", "已安装")
            : versionConflict(detail) ? t("Update unavailable", "暂不可更新") : connectorUpgrade(detail) ? t("Update", "更新") : t("Install", "安装")}
        </Button>}
      </header>
      {needsMigration(detail) ? <p role="status">{detail.reason ?? t("This release needs to be migrated before it can be installed from the marketplace.",
        "此版本需要迁移，才能从市场安装。")}</p>
        : !canInstall && !installed(detail) && <p>{t("Install from a connected Duya Desktop or the local CLI.", "请通过已连接的 Duya 桌面端或本机命令行安装。")}</p>}
      {versionConflict(detail) && <p>{t("In-app upgrades are not supported. The installed version will not be replaced.",
        "当前不支持在应用内升级，已安装版本不会被替换。")}</p>}
      {error !== undefined && <p role="alert">{error || t("The catalog could not be refreshed.", "未能刷新市场目录。")}</p>}
      {installError && <p role="alert">{installError}</p>}
      {app && <SettingsSection title={t("Apps", "应用")}>
        {remoteMcp ? <RemoteMcpSettings key={app} port={remoteMcp} zh={zh} revision={mcpRevision} onChanged={onMcpChanged} onlyPreset={app} displayName={detail.name}
            installRequiresRegistry={detail.canUpdateConnector} installing={installConnector === detailKey}
            onInstall={() => { setInstallConnector(undefined); if (!detail.canUpdateConnector) void install(detail); }}
            onCancelInstall={() => setInstallConnector(undefined)} />
          : <div className="duya-market-app-static">
              {detailIcon && <span className="duya-hub-mark"><img src={detailIcon} alt="" /></span>}
              <div><strong>{detail.name}</strong><p>{mcpNeedsConnection
                ? t("Connect to the local Kernel before adding an account.", "请先连接本地 Kernel，再添加账号。")
                : t("To add an account, open Duya Desktop with a local Kernel. Web and remote Kernel sessions can only browse this app.",
                  "添加 GitHub 账号需要使用连接本地 Kernel 的 Duya 桌面端。网页和远程 Kernel 会话只能浏览此应用。")}</p></div>
            </div>}
      </SettingsSection>}
      {intro && <section aria-label="README" className="duya-market-intro">
        <MarkdownView inert source={intro.slice(0, 8000)} />
      </section>}
      {detailContributions?.has("skill") && <MarketplaceSkills key={detailKey} port={port} item={detail} zh={zh} />}
      {detail.kind !== "connector" && detailContributions && [...detailContributions].some(tag => tag !== "skill") && <div className="duya-market-contributions" role="group" aria-label={t("Declared contributions", "声明的贡献")}>
        {groupKeys.map(group => {
          const tags = groups[group].filter(tag => tag !== "skill" && detailContributions.has(tag));
          return tags.length > 0 && <SettingsSection key={group} title={facets[group]}>
            <ul>{tags.map(tag => <li key={tag}>{contributionLabel[tag]}</li>)}</ul>
          </SettingsSection>;
        })}
      </div>}
      <SettingsSection title={t("Information", "信息")}>
        <dl className="duya-market-info">
          <dt>{t("Publisher", "开发者")}</dt><dd>{detail.publisher}</dd>
          {detail.category && <><dt>{t("Category", "分类")}</dt><dd>{detail.category}</dd></>}
          <dt>{t("Version", "版本")}</dt><dd>{detail.version}</dd>
          <dt>{t("Package type", "包类型")}</dt><dd>{kindLabel(detail)}</dd>
          <dt>{t("Identifier", "标识符")}</dt><dd>{detail.id}</dd>
          <dt>{t("Status", "状态")}</dt><dd>{statusLabel(detail)}</dd>
          {detail.installedVersion && versionConflict(detail) && <><dt>{t("Installed version", "已安装版本")}</dt><dd>{detail.installedVersion}</dd></>}
        </dl>
      </SettingsSection>
      <p className="duya-settings-description">{app
        ? detail.kind === "connector"
          ? t("You can install this connector without connecting an account and sign in later.", "可以先安装连接器，之后再登录账号。")
          : t("Only GitHub authorization connects the app. You can install the skills without connecting.", "只有在 GitHub 授权才会连接应用。也可以先不连接，只安装技能。")
        : t("Installation does not grant permissions or enable connections.", "安装不会授予权限或启用连接。")}</p>
    </section>}
  </>;
}
