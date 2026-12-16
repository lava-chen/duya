import React, { useState } from "react";
import { Icon, Menu, MenuItem, MenuSearch, MenuSectionLabel, MenuSeparator, MenuSubmenu } from "@duya/ui/primitives";
import type { HostLocalEnvironmentInput, HostLocalEnvironmentPreset } from "@duya/ui";
import { LocalEnvironmentDialog } from "./local-environment-dialog";
import styles from "./new-chat-context.module.css";

export function NewChatContext({ zh, workspace, recents, chooseWorkspace, onWorkspace, presets = [], selectedPreset, onPreset, savePreset, chooseFolder, revokeTrust }: {
  zh: boolean;
  workspace: string;
  recents: readonly string[];
  chooseWorkspace?: () => void;
  onWorkspace(path: string): void;
  presets?: readonly HostLocalEnvironmentPreset[];
  selectedPreset?: HostLocalEnvironmentPreset;
  onPreset?(preset?: HostLocalEnvironmentPreset): void;
  savePreset?(input: HostLocalEnvironmentInput): Promise<void>;
  chooseFolder?: () => Promise<string | null>;
  revokeTrust?: () => void;
}) {
  const [dialog, setDialog] = useState<"create" | HostLocalEnvironmentPreset>();
  const [envQuery, setEnvQuery] = useState("");
  const [workspaceQuery, setWorkspaceQuery] = useState("");
  const t = (en: string, cn: string) => zh ? cn : en;
  const thisComputer = t("This computer", "这台电脑");
  const local = t("Local", "本地");
  const title = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) || path;
  const match = (input: string, query: string) => input.toLowerCase().includes(query.trim().toLowerCase());
  const visiblePresets = presets.filter(preset => match(preset.name, envQuery));
  const visibleLocal = match(`${thisComputer} ${local} local:default`, envQuery);
  const workspaceOptions = selectedPreset ? selectedPreset.roots.map(root => root.path) : recents;
  const matches = workspaceOptions.filter(path => match(path, workspaceQuery));
  const triggerClassName = `duya-menu-trigger ${styles.trigger}`;
  const panelClassName = styles.panel;
  return <>
    <Menu label={t("Environment", "运行环境")} placement="top-start" triggerClassName={triggerClassName} panelClassName={panelClassName}
      trigger={<><Icon name="computer" size="sm" /><span>{selectedPreset?.name ?? thisComputer}</span><Icon name="chevronDown" size="sm" /></>}>
      <MenuSearch label={t("Search environments", "搜索环境")} value={envQuery} onChange={setEnvQuery}
        placeholder={t("Search environments", "搜索环境")} />
      <MenuSeparator />
      {visibleLocal || visiblePresets.length ? <>
        <MenuSectionLabel>{local}</MenuSectionLabel>
        {visibleLocal && <MenuItem icon="computer" checked={!selectedPreset} onClick={() => onPreset?.()}>{thisComputer}</MenuItem>}
        {visiblePresets.map(preset => <MenuItem key={preset.id} icon="computer" checked={selectedPreset?.id === preset.id}
          onClick={() => onPreset?.(preset)}>{preset.name}</MenuItem>)}
      </> : <MenuSectionLabel>{t("No matching environment", "没有匹配的环境")}</MenuSectionLabel>}
      {savePreset && <>
        <MenuSeparator />
        <MenuItem icon="plus" onClick={() => setDialog("create")}>{t("Create environment…", "创建环境…")}</MenuItem>
        {visiblePresets.length > 0 && <MenuSubmenu label={t("Edit environment", "编辑环境")} icon="settings">
          {visiblePresets.map(preset => <MenuItem key={preset.id} onClick={() => setDialog(preset)}>{preset.name}</MenuItem>)}
        </MenuSubmenu>}
      </>}
    </Menu>
    <Menu label={t("Workspace", "工作区")} placement="top-start" triggerClassName={triggerClassName} panelClassName={panelClassName}
      trigger={<><Icon name="folder" size="sm" /><span title={workspace || undefined}>{workspace ? title(workspace) : t("Choose workspace", "选择工作区")}</span><Icon name="chevronDown" size="sm" /></>}>
      <MenuSearch label={t("Search workspaces", "搜索工作区")} value={workspaceQuery} onChange={setWorkspaceQuery}
        placeholder={t("Search workspaces", "搜索工作区")} />
      <MenuSeparator />
      {matches.length ? <>
        <MenuSectionLabel>{selectedPreset ? t("Environment folders", "环境目录") : t("Recent", "最近")}</MenuSectionLabel>
        {matches.map(path => <MenuItem icon="folder" title={path} key={path} checked={path === workspace}
          onClick={() => onWorkspace(path)}>{title(path)}</MenuItem>)}
        {chooseWorkspace && !selectedPreset && <MenuSeparator />}
      </> : <MenuSectionLabel>{workspaceQuery.trim() ? t("No matching workspace", "没有匹配的工作区") : t("No recent workspaces", "暂无最近工作区")}</MenuSectionLabel>}
      {chooseWorkspace && !selectedPreset && <MenuItem icon="folderPlus" onClick={chooseWorkspace}>{t("Open folder…", "打开文件夹…")}</MenuItem>}
      {revokeTrust && <MenuItem onClick={revokeTrust}>{t("Revoke folder trust", "撤销文件夹信任")}</MenuItem>}
    </Menu>
    {dialog && savePreset && <LocalEnvironmentDialog zh={zh} preset={dialog === "create" ? undefined : dialog}
      recent={recents} chooseFolder={chooseFolder} close={() => setDialog(undefined)}
      save={async input => { await savePreset(input); setDialog(undefined); }} />}
  </>;
}
