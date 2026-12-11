import React, { useEffect, useRef, useState } from "react";
import { Button, Dialog, Icon, Input, Menu, MenuItem, MenuSearch, MenuSectionLabel, MenuSeparator } from "@duya/ui/primitives";
import { isWorkerModelProfile } from "../worker-model-profile.js";
import { activateCatalogModel, catalogModelOptions } from "@duya/ui";
import type { CatalogModelOption, HostContext, HostLocalEnvironmentPreset } from "@duya/ui";
import type { SessionSummary } from "@duya/plugin/session";
import { projectIcons, projectColors, sameWorkspace, workspaceName, type ProjectStyle, type ProjectWorkspace } from "./project-launch.js";
import styles from "./coordinator.module.css";

export function NewProjectDialog({ host, projects, zh, onClose, onOpenExisting, onCreate }: {
  host: HostContext;
  projects: readonly SessionSummary[];
  zh: boolean;
  onClose(): void;
  onOpenExisting(id: string): void;
  onCreate(title: string, workspace: ProjectWorkspace, id: string, appearance: ProjectStyle, workerProfiles: readonly string[]): Promise<void>;
}) {
  const t = (en: string, cn: string) => zh ? cn : en;
  const [presets, setPresets] = useState<readonly HostLocalEnvironmentPreset[]>([]);
  const [workerModels, setWorkerModels] = useState<readonly CatalogModelOption[]>([]);
  const [workerProfiles, setWorkerProfiles] = useState<string[]>([]);
  const [title, setTitle] = useState("");
  const [workspace, setWorkspace] = useState<ProjectWorkspace>();
  const [workspaceQuery, setWorkspaceQuery] = useState("");
  const [iconQuery, setIconQuery] = useState("");
  const [appearance, setAppearance] = useState<ProjectStyle>({ icon: "plugin", color: "neutral" });
  const [busy, setBusy] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);
  const lastRequest = useRef<{ key: string; id: string } | null>(null);
  const port = host.config?.localEnvironments;
  useEffect(() => {
    let alive = true;
    void port?.list().then(list => { if (alive) setPresets(list); }).catch(() => {});
    return () => { alive = false; };
  }, [port]);

  const modelsPort = host.config;
  useEffect(() => {
    let alive = true;
    void modelsPort?.models?.().then(models => {
      if (alive) setWorkerModels(catalogModelOptions(models, Boolean(modelsPort.activateModel)).flatMap(option => {
        const profileIds = option.profileIds.filter(id => id !== "default" && isWorkerModelProfile(id));
        return (modelsPort.activateModel && option.route.accountId) || profileIds.length ? [{ ...option, profileIds }] : [];
      }));
    }).catch(() => {});
    return () => { alive = false; };
  }, [modelsPort]);

  const workspaceLabel = workspace?.preset?.name ?? (workspace ? workspaceName(workspace.path) : t("Choose workspace", "选择工作区"));
  const filteredPresets = presets.filter(preset =>
    `${preset.name} ${preset.cwd}`.toLowerCase().includes(workspaceQuery.trim().toLowerCase()));
  const options = projectIcons.filter(([id, en, cn]) => `${id} ${en} ${cn}`.toLowerCase().includes(iconQuery.trim().toLowerCase()));
  const existing = workspace && projects.find(p => sameWorkspace(p.workspace, workspace.path));
  const choose = async () => {
    if (lock.current || choosing) return;
    setChoosing(true);
    setError("");
    try {
      const path = await host.bridge.chooseDirectory?.();
      if (path) setWorkspace({ path });
    } catch {
      setError(t("Could not open the folder picker.", "无法打开文件夹选择器。"));
    } finally {
      setChoosing(false);
    }
  };
  const close = () => { if (!lock.current && !choosing) onClose(); };
  return <Dialog title={t("Create project", "创建项目")} className={styles.newProjectDialog} onClose={close}
    closeLabel={t("Close", "关闭")} closeDisabled={busy || choosing}>
    <form onKeyDown={event => {
      if (event.key === "Enter" && (event.target as HTMLElement).matches('input[type="search"]')) event.preventDefault();
    }} onSubmit={event => {
      event.preventDefault();
      if (!workspace || lock.current || choosing) return;
      if (existing) { onOpenExisting(existing.actorId); return; }
      const name = title.trim();
      if (!name) return;
      const key = JSON.stringify([name, workspace, appearance, workerProfiles]);
      if (lastRequest.current?.key !== key) lastRequest.current = { key, id: crypto.randomUUID() };
      lock.current = true;
      setBusy(true);
      setError("");
      const requestId = lastRequest.current.id;
      void (async () => {
        const granted: string[] = [];
        for (const route of workerProfiles) {
          const option = workerModels.find(model => model.id === route);
          if (!modelsPort || !option) throw new Error(t("A selected Worker model is unavailable.", "选中的 Worker 模型已不可用。"));
          const { id } = await activateCatalogModel(modelsPort, option, option.profileIds[0]);
          if (id === "default" || !isWorkerModelProfile(id)) throw new Error("Invalid Worker model route.");
          granted.push(id);
        }
        await onCreate(name, workspace, requestId, appearance, granted);
      })().catch(cause => {
        setError(cause instanceof Error ? cause.message : String(cause));
      }).finally(() => { lock.current = false; setBusy(false); });
    }}>
      <p className={styles.projectIntro}>{t("Create a focused chat where agents can coordinate their work.", "创建一个专注的聊天，让智能体在其中协调工作")}</p>
      <div className={styles.projectIdentity}>
        <Menu label={t("Project icon and color", "项目图标与颜色")} placement="bottom-start"
          triggerClassName={styles.projectGlyph} panelClassName={styles.iconMenu}
          trigger={<span data-project-color={appearance.color}><Icon name={appearance.icon} /></span>}>
          <MenuSearch showIcon value={iconQuery} onChange={setIconQuery} label={t("Search icons", "搜索图标")} placeholder={t("Search icons…", "搜索图标…")} />
          <div className={styles.projectColors} role="group" aria-label={t("Colors", "颜色")}>
            {projectColors.map(([id, en, cn]) => <MenuItem key={id} keepOpen checked={appearance.color === id}
              aria-label={t(en, cn)} disabled={busy} onClick={() => setAppearance(current => ({ ...current, color: id }))}>
              <span data-color-sample data-project-color={id} />
            </MenuItem>)}
          </div>
          <MenuSectionLabel>{t("Symbols", "符号")}</MenuSectionLabel>
          <div className={styles.projectIcons}>
            {options.map(([id, en, cn]) => <MenuItem key={id} checked={appearance.icon === id} aria-label={t(en, cn)}
              title={t(en, cn)} disabled={busy} onClick={() => setAppearance(current => ({ ...current, icon: id }))}>
              <Icon name={id} />
            </MenuItem>)}
          </div>
          {!options.length && <span className={styles.menuEmpty}>{t("No matching icons", "没有匹配的图标")}</span>}
        </Menu>
        <Input data-duya-dialog-focus aria-label={t("Project name", "项目名称")} placeholder={t("New project", "新建项目")}
          value={title} maxLength={100} required={!existing} disabled={busy}
          onChange={event => setTitle(event.currentTarget.value)} />
      </div>
      <div className={styles.workspacePick}>
        <span>{t("Workspace", "工作区")}</span>
        <Menu label={t("Workspace", "工作区")} placement="bottom-end" triggerClassName={styles.workspaceTrigger}
          panelClassName={styles.workspaceMenu}
          trigger={<><span title={workspace?.path}>{workspaceLabel}</span><Icon name="chevronDown" size="sm" /></>}>
          <MenuSearch showIcon value={workspaceQuery} onChange={setWorkspaceQuery} label={t("Search workspaces", "搜索工作区")}
            placeholder={t("Search local workspaces…", "搜索本地工作区…")} />
          <MenuSectionLabel>{t("Saved workspaces", "已保存的工作区")}</MenuSectionLabel>
          {filteredPresets.map(preset => <MenuItem key={preset.id} icon="folder" checked={preset.id === workspace?.preset?.id}
            disabled={busy || choosing || !preset.roots.some(root => root.path === preset.cwd && root.mode === "read_write")}
            onClick={() => { setWorkspace({ path: preset.cwd, preset }); setWorkspaceQuery(""); }}>
            <span>{preset.name}</span><small title={preset.cwd}>{preset.cwd}</small>
          </MenuItem>)}
          {!filteredPresets.length && <span className={styles.menuEmpty}>{t("No matching workspaces", "没有匹配的工作区")}</span>}
          {host.bridge.chooseDirectory && <><MenuSeparator /><MenuItem icon="folderPlus" disabled={busy || choosing}
            onClick={() => { setWorkspaceQuery(""); void choose(); }}>{t("Open folder…", "打开文件夹…")}</MenuItem></>}
        </Menu>
      </div>
      {!existing && workerModels.length > 0 && <details className={styles.workerModels}>
        <summary>{t("Allowed Worker models", "允许 Worker 使用的模型")}{workerProfiles.length ? ` · ${workerProfiles.length}` : ""}</summary>
        <p>{t("Only selected additional models are available to this project. The Coordinator still uses its default model.",
          "只给此项目额外授权选中的模型，Coordinator 仍使用原来的默认模型。")}</p>
        <div className={styles.workerModelList}>
          {workerModels.map(model => <label key={model.id}>
            <input type="checkbox" disabled={busy || choosing || (workerProfiles.length >= 8 && !workerProfiles.includes(model.id))}
              checked={workerProfiles.includes(model.id)}
              onChange={event=>{ const checked = event.currentTarget.checked; setWorkerProfiles(current => checked
                ? [...current, model.id] : current.filter(id=>id!==model.id)); }} />
            <span>{model.name}<small>{model.accountLabel}</small></span>
          </label>)}
        </div>
      </details>}
      {existing && <p className={styles.projectNote}>{t("A project already uses this folder. Open it to keep its existing plan and history.", "这个目录已有项目，直接打开可保留原有计划和历史。")}</p>}
      {error && <p role="alert" className={styles.projectError}>{error}</p>}
      <footer className={styles.projectDialogFooter}>
        <Button type="submit" disabled={!workspace || (!existing && !title.trim()) || busy || choosing}>
          {busy ? t("Creating…", "创建中…") : existing ? t("Open existing project", "打开已有项目") : t("Create project", "创建项目")}
        </Button>
      </footer>
    </form>
  </Dialog>;
}
