import React, { useState } from "react";
import { Icon, Menu, MenuItem, MenuSearch, MenuSectionLabel, MenuSeparator } from "@duya/ui/primitives";
import styles from "./new-chat-context.module.css";

export function NewChatContext({ zh, workspace, recents, chooseWorkspace, onWorkspace }: {
  zh: boolean;
  workspace: string;
  recents: readonly string[];
  chooseWorkspace?: () => void;
  onWorkspace(path: string): void;
}) {
  const [envQuery, setEnvQuery] = useState("");
  const [workspaceQuery, setWorkspaceQuery] = useState("");
  const t = (en: string, cn: string) => zh ? cn : en;
  const thisComputer = t("This computer", "这台电脑");
  const local = t("Local", "本地");
  const title = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) || path;
  const match = (input: string, query: string) => input.toLowerCase().includes(query.trim().toLowerCase());
  const matches = recents.filter(path => match(path, workspaceQuery));
  const triggerClassName = `duya-menu-trigger ${styles.trigger}`;
  const panelClassName = styles.panel;
  return <>
    <Menu label={t("Environment", "运行环境")} placement="top-start" triggerClassName={triggerClassName} panelClassName={panelClassName}
      trigger={<><Icon name="computer" size="sm" /><span>{thisComputer}</span><Icon name="chevronDown" size="sm" /></>}>
      <MenuSearch label={t("Search environments", "搜索环境")} value={envQuery} onChange={setEnvQuery}
        placeholder={t("Search environments", "搜索环境")} />
      <MenuSeparator />
      {match(`${thisComputer} ${local} local:default`, envQuery) ? <>
        <MenuSectionLabel>{local}</MenuSectionLabel>
        <MenuItem icon="computer" checked>{thisComputer}</MenuItem>
      </> : <MenuSectionLabel>{t("No matching environment", "没有匹配的环境")}</MenuSectionLabel>}
    </Menu>
    <Menu label={t("Workspace", "工作区")} placement="top-start" triggerClassName={triggerClassName} panelClassName={panelClassName}
      trigger={<><Icon name="folder" size="sm" /><span title={workspace || undefined}>{workspace ? title(workspace) : t("Choose workspace", "选择工作区")}</span><Icon name="chevronDown" size="sm" /></>}>
      <MenuSearch label={t("Search workspaces", "搜索工作区")} value={workspaceQuery} onChange={setWorkspaceQuery}
        placeholder={t("Search workspaces", "搜索工作区")} />
      <MenuSeparator />
      {matches.length ? <>
        <MenuSectionLabel>{t("Recent", "最近")}</MenuSectionLabel>
        {matches.map(path => <MenuItem icon="folder" title={path} key={path} checked={path === workspace}
          onClick={() => onWorkspace(path)}>{title(path)}</MenuItem>)}
        {chooseWorkspace && <MenuSeparator />}
      </> : <MenuSectionLabel>{workspaceQuery.trim() ? t("No matching workspace", "没有匹配的工作区") : t("No recent workspaces", "暂无最近工作区")}</MenuSectionLabel>}
      {chooseWorkspace && <MenuItem icon="folderPlus" onClick={chooseWorkspace}>{t("Open folder…", "打开文件夹…")}</MenuItem>}
    </Menu>
  </>;
}
