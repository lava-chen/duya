import React, { useState } from "react";
import type { HostLocalEnvironmentInput, HostLocalEnvironmentPreset } from "@duya/ui";
import { Button, Dialog, Icon, IconButton, Input, Select } from "@duya/ui/primitives";
import styles from "./new-chat-context.module.css";

type Root = HostLocalEnvironmentInput["roots"][number];

export function parseEnvironmentVariables(text: string): Record<string, string> {
  const values = new Map<string, string>();
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) throw new Error(String(index + 1));
    let value = match[2];
    if (value.startsWith('"')) {
      const start = index;
      for (;;) {
        try {
          const decoded = JSON.parse(value) as unknown;
          if (typeof decoded !== "string") throw new Error();
          value = decoded;
          break;
        } catch {
          if (++index >= lines.length) throw new Error(String(start + 1));
          value += `\\n${lines[index]}`;
        }
      }
    }
    values.set(match[1], value);
  }
  return Object.fromEntries(values);
}

export function LocalEnvironmentDialog({ zh, preset, recent, chooseFolder, save, close }: {
  zh: boolean;
  preset?: HostLocalEnvironmentPreset;
  recent: readonly string[];
  chooseFolder?: () => Promise<string | null>;
  save(input: HostLocalEnvironmentInput): Promise<void>;
  close(): void;
}) {
  const t = (en: string, cn: string) => zh ? cn : en;
  const [name, setName] = useState(preset?.name ?? "");
  const [roots, setRoots] = useState<readonly Root[]>(preset?.roots ?? []);
  const [cwd, setCwd] = useState(preset?.cwd ?? "");
  const [variables, setVariables] = useState(Object.entries(preset?.envVars ?? {}).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join("\n"));
  const [editingVariables, setEditingVariables] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [pickerBusy, setPickerBusy] = useState(false);
  const title = editingVariables ? t("Environment variables", "环境变量")
    : preset ? t("Edit environment", "编辑环境") : t("Create environment", "创建环境");

  function addFolder(path: string) {
    if (!path || roots.some(root => root.path === path) || roots.length >= 16) return;
    setRoots(current => current.some(root => root.path === path) || current.length >= 16 ? current : [...current, { path, mode: "read_write" }]);
    setCwd(current => current || path);
  }
  function removeFolder(path: string) {
    const next = roots.filter(root => root.path !== path);
    setRoots(next);
    if (cwd === path) setCwd(next[0]?.path ?? "");
  }
  function readVariables() {
    try { return parseEnvironmentVariables(variables); }
    catch (cause) {
      const line = cause instanceof Error ? cause.message : "?";
      setError(t(`Check KEY=value on line ${line}.`, `请检查第 ${line} 行的 KEY=value 格式。`));
      return undefined;
    }
  }

  const busy = pending || pickerBusy;
  const back = () => { setEditingVariables(false); setError(""); };
  const dismiss = () => { if (!busy) close(); };
  const pickFolder = async () => {
    if (!chooseFolder || busy) return;
    setPickerBusy(true); setError("");
    try { const path = await chooseFolder(); if (path) addFolder(path); }
    catch { setError(t("Could not open the folder picker.", "无法打开文件夹选择器。")); }
    finally { setPickerBusy(false); }
  };
  const recentFolders = recent.filter(path => !roots.some(root => root.path === path));

  return <Dialog title={title} className={styles.environmentDialog} onClose={editingVariables ? back : dismiss}
    leading={editingVariables && <IconButton icon="chevronLeft" label={t("Back", "返回")} onClick={back} />}
    trailing={<IconButton icon="close" label={t("Close", "关闭")} disabled={busy} onClick={dismiss} />}>
    {editingVariables ? <div className={styles.form}>
      <label><textarea autoFocus aria-label={title} className={styles.variableEditor} spellCheck={false} value={variables}
        placeholder={'NODE_ENV=development\nBUILD_MODE="preview"'} onChange={event => { setVariables(event.target.value); setError(""); }} /></label>
      <p>{t("One KEY=value per line. Quote a value to use escapes such as \\n. This is not a secret store.", "每行填写一个 KEY=value。值用双引号包裹时可用 \\n 等转义。请勿填写密钥。")}</p>
      {error && <p role="alert">{error}</p>}
      <div className={styles.footer}><Button className={styles.primary} onClick={() => {
        if (readVariables()) { setEditingVariables(false); setError(""); }
      }}>{t("Done", "完成")}</Button></div>
    </div> : <div className={styles.form}>
      <p className={styles.localLabel}><Icon name="computer" size="sm" />{t("Local", "本地")}</p>
      <label>{t("Name", "名称")}<Input data-duya-dialog-focus maxLength={80} value={name} onChange={event => setName(event.target.value)} placeholder={t("My project", "我的项目")} /></label>
      <div className={styles.sectionHeader}>
        <strong>{t("Folders", "文件夹")}</strong>
        {recentFolders.length > 0 ? <Select className={styles.addFolder} value="" aria-label={t("Add a folder", "添加文件夹")}
          disabled={busy || roots.length >= 16} onChange={event => {
            if (event.target.value === "choose") void pickFolder(); else addFolder(event.target.value);
          }}>
          <option value="">{t("+ Add", "＋ 添加")}</option>
          {recentFolders.map(path => <option value={path} key={path}>{path}</option>)}
          {chooseFolder && <option value="choose">{t("Choose folder…", "选择文件夹…")}</option>}
        </Select> : chooseFolder && <Button className={styles.addFolder} disabled={busy || roots.length >= 16}
          onClick={() => void pickFolder()}><Icon name="plus" size="sm" />{t("Add", "添加")}</Button>}
      </div>
      {!roots.length && <p className={styles.folderEmpty}>{t("Choose where new sessions should start.", "选择会话启动的文件夹。")}</p>}
      {roots.map(root => <div key={root.path} className={styles.folderRow}>
        <span title={root.path}>{root.path}</span>
        <Select value={root.mode} aria-label={t(`Permissions for ${root.path}`, `${root.path} 的读写权限`)}
          disabled={pending} onChange={event => {
            const mode = event.target.value === "read_only" ? "read_only" : "read_write";
            setRoots(current => current.map(item => item.path === root.path ? { ...item, mode } : item));
          }}>
          <option value="read_write">{t("Read/write", "读写")}</option>
          <option value="read_only">{t("Read only", "只读")}</option>
        </Select>
        <IconButton icon="close" label={t(`Remove ${root.path}`, `移除 ${root.path}`)} disabled={pending} onClick={() => removeFolder(root.path)} />
      </div>)}
      {roots.length > 1 && <label>{t("Starting folder", "启动目录")}
        <Select value={cwd} disabled={pending} onChange={event => setCwd(event.target.value)}>
          {roots.map(root => <option key={root.path} value={root.path}>{root.path}</option>)}
        </Select>
      </label>}
      <Button className={styles.variableRow} disabled={pending} onClick={() => { setError(""); setEditingVariables(true); }}>
        <span>{t("Environment variables", "环境变量")}</span><Icon name="forward" size="sm" />
      </Button>
      {error && <p role="alert">{error}</p>}
      <div className={styles.footer}>
        <Button disabled={pending || pickerBusy} onClick={close}>{t("Cancel", "取消")}</Button>
        <Button className={styles.primary} disabled={busy || !cwd || !name.trim()} onClick={async () => {
          const envVars = readVariables();
          if (!envVars) { setEditingVariables(true); return; }
          setError(""); setPending(true);
          try { await save({ ...(preset && { id: preset.id }), name, roots, cwd, envVars }); }
          catch (cause) { setError(cause instanceof Error ? cause.message : t("Could not save the environment.", "无法保存环境。")); }
          finally { setPending(false); }
        }}>{preset ? t("Save", "保存") : t("Create", "创建")}</Button>
      </div>
    </div>}
  </Dialog>;
}
