import { hostConnectorForPlugin } from "@duya/plugin";
import type { RemoteMcpPort } from "../mcp-connection-port";
import { RemoteMcpSettings } from "./remote-mcp-settings";
import React, { useEffect, useId, useRef, useState } from "react";
import type { MarketplaceListing, MarketplacePort } from "@duya/plugin";
import { MarkdownView } from "@duya/ui/agent";
import { Button, Icon } from "@duya/ui/primitives";
import { SettingsGroup, SettingsRow, SettingsSection } from "@duya/ui/settings";
import { PluginHubEmpty, PluginHubGroup, PluginHubItem } from "@duya/ui/shell";

type Props = {
  port: MarketplacePort;
  zh: boolean;
  query: string;
  order: "asc" | "desc";
  revision: number;
  canInstall: boolean;
  remoteMcp?: RemoteMcpPort;
  onInstalled(): void;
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
  return new Set(item.kind === "skill-pack" ? ["skill"] : item.kind === "sandbox-view" ? ["ui"] : []);
}

function errorText(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message.slice(0, 500) : fallback;
}

export function Marketplace({ port, zh, query, order, revision, canInstall, onInstalled, remoteMcp }: Props) {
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
  const isGitHubMigration = (item: MarketplaceListing) => item.id === "duya-official.github" &&
    item.kind === "connector" && item.installedVersion === "0.1.0" && item.version === "0.2.0";
  const versionConflict = (item: MarketplaceListing) => Boolean(item.installedVersion) && !installed(item) && !isGitHubMigration(item);
  const needsMigration = (item: MarketplaceListing) => item.kind === "legacy" || item.availability === "migration-required";
  const statusLabel = (item: MarketplaceListing) => installed(item) ? t("Installed", "已安装")
    : needsMigration(item) ? t("Migration required", "待迁移")
      : versionConflict(item) ? t("Different version installed", "已安装其他版本") : t("Available", "可安装");
  const kindLabel = (item: MarketplaceListing) => item.kind === "skill-pack" ? t("Skill pack", "技能包")
    : item.kind === "connector" ? t("App Connector", "应用连接器")
    : item.kind === "sandbox-view" ? t("Sandboxed view", "沙盒界面") : t("Legacy plug-in", "旧格式插件");

  const connector = detail?.kind === "connector" ? hostConnectorForPlugin(detail.id, detail.publisher) : undefined;

  async function install(item: MarketplaceListing) {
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
    } catch (cause) {
      if (activeRequest.current === port) setInstallError(errorText(cause, t("Could not install the plug-in.", "无法安装插件。")));
    } finally {
      installing.current = false;
      setPending(false);
    }
  }

  const detailContributions = detail && listedContributions(detail);
  return <>
    <div hidden={Boolean(detail)}>
      <div className="duya-hub-filter-group" ref={facetGroup} role="group" aria-label={t("Marketplace contributions", "插件市场贡献筛选")}>
        {(["all", ...groupKeys] as const).map(key => <Button key={key} className="duya-hub-chip"
          aria-pressed={facet === key} onClick={() => setFacet(key)}>
          {facets[key]}
        </Button>)}
      </div>
      <div className="duya-hub-content">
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
              status={statusLabel(item)}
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
    {detail && <section aria-labelledby={titleId}>
      <Button className="duya-settings-nav-button duya-settings-back" disabled={pending || connectingRelease === detailKey}
        onClick={() => { setSelected(undefined); setInstallError(""); }}>
        <Icon name="back" />{t("Back to Marketplace", "返回插件市场")}
      </Button>
      <h2 id={titleId} ref={detailHeading} tabIndex={-1}>{detail.name}</h2>
      {detail.description && <p className="duya-settings-description">{detail.description}</p>}
      <SettingsSection title={t("Release", "版本信息")}>
        <SettingsGroup>
          <SettingsRow title={t("Publisher", "发布者")} control={detail.publisher} />
          <SettingsRow title={t("Identifier", "标识符")} control={<span className="duya-settings-value">{detail.id}</span>} />
          <SettingsRow title={t("Version", "版本")} control={detail.version} />
          <SettingsRow title={t("Package type", "包类型")} control={kindLabel(detail)} />
          {detail.category && <SettingsRow title={t("Category", "分类")} control={detail.category} />}
          {detail.installedVersion && <SettingsRow title={t("Installed version", "已安装版本")} control={detail.installedVersion} />}
          <SettingsRow title={t("Status", "状态")} description={statusLabel(detail)}
            control={!needsMigration(detail) && <Button className="duya-hub-primary"
              disabled={!current || pending || connectingRelease === detailKey || !canInstall || installed(detail) || versionConflict(detail)}
              onClick={() => {
                if (connector && remoteMcp) setConnectingRelease(detailKey);
                else void install(detail);
              }}>
              {pending ? t("Installing…", "安装中…") : installed(detail) ? t("Installed", "已安装")
                : versionConflict(detail) ? t("Update unavailable", "暂不可更新") : t("Install", "安装")}
            </Button>} />
        </SettingsGroup>
        {needsMigration(detail) ? <p role="status">{detail.reason ?? t("This release needs to be migrated before it can be installed from the marketplace.",
          "此版本需要迁移，才能从市场安装。")}</p>
          : !canInstall && !installed(detail) && <p>{t("Install from a connected Duya Desktop or the local CLI.", "请通过已连接的 Duya 桌面端或本机命令行安装。")}</p>}
        {versionConflict(detail) && <p>{t("In-app upgrades are not supported. The installed version will not be replaced.",
          "当前不支持在应用内升级，已安装版本不会被替换。")}</p>}
        {error !== undefined && <p role="alert">{error || t("The catalog could not be refreshed.", "未能刷新市场目录。")}</p>}
        {installError && <p role="alert">{installError}</p>}
      </SettingsSection>
      {connector && remoteMcp && (installed(detail) || connectingRelease === detailKey) && <RemoteMcpSettings
        key={detailKey} port={remoteMcp} zh={zh} onlyPreset={connector} revision={accountRevision}
        onChanged={() => setAccountRevision(value => value + 1)} installing={!installed(detail) && connectingRelease === detailKey}
        onInstall={() => { setConnectingRelease(undefined); void install(detail); }}
        onCancelInstall={() => setConnectingRelease(undefined)} />}
      {!!detailContributions?.size && <div role="group" aria-label={t("Declared contributions", "声明的贡献")}>
        <p className="duya-settings-description">{t("Declared in the catalog. Installation does not grant permissions or enable connections.",
          "以下内容由目录声明。安装不会授予权限或启用连接。")}</p>
        {groupKeys.map(group => {
          const tags = groups[group].filter(tag => detailContributions.has(tag));
          return tags.length > 0 && <SettingsSection key={group} title={facets[group]}>
            <SettingsGroup>
              {tags.map(tag => <SettingsRow key={tag} title={contributionLabel[tag]} />)}
            </SettingsGroup>
          </SettingsSection>;
        })}
      </div>}
      {detail.readme?.trim() && <SettingsSection title="README">
        <MarkdownView inert source={detail.readme.slice(0, 8000)} />
      </SettingsSection>}
    </section>}
  </>;
}
