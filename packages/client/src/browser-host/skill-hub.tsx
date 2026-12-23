import React, { useEffect, useRef, useState } from "react";
import { splitSkillDocument } from "@duya/plugin";
import "./skill-hub.css";
import { MarkdownView } from "@duya/ui/agent";
import { Button, Dialog, Icon, IconButton, Menu, MenuItem, Switch } from "@duya/ui/primitives";
import { PluginHubItem } from "@duya/ui/shell";

export type SkillReference =
  | { kind: "plugin"; id: string; plugin: string; managed?: boolean; name?: string }
  | { kind: "workspace"; id: string; workspaceId: string };

type Action = () => void | Promise<void>;
export interface SkillControls {
  enabled?: boolean;
  readMarkdown?(): Promise<string>;
  setEnabled?(enabled: boolean): void | Promise<void>;
  open?: Action;
  reveal?: Action;
  trySkill?: Action;
  uninstall?: Action;
}

export interface SkillPresentation {
  name: string;
  description: string;

  controls?: SkillControls;
}
type Translate = (en: string, zh: string) => string;
type Run = (action: Action) => void;

function SkillMenu({ name, t, actions, markdown, run, busy, details }: {
  name: string; t: Translate; actions?: SkillControls; markdown?: string; run: Run; busy?: boolean; details?: () => void;
}) {
  const canCopy = markdown !== undefined && typeof navigator.clipboard?.writeText === "function";
  if (!details && !actions?.open && !actions?.reveal && !canCopy) return null;
  return <Menu icon="more" label={t(`Actions for ${name}`, `${name} 的操作`)} placement="bottom-end">
    {details && <MenuItem onClick={details}>{t("View details", "查看详情")}</MenuItem>}
    {actions?.open && <MenuItem disabled={busy} onClick={() => run(actions.open!)}>{t("Open skill", "打开技能")}</MenuItem>}
    {actions?.reveal && <MenuItem disabled={busy} onClick={() => run(actions.reveal!)}>{t("Show in file manager", "在文件管理器中显示")}</MenuItem>}
    {canCopy && <MenuItem disabled={busy} onClick={() => run(() => navigator.clipboard.writeText(markdown))}>{t("Copy Markdown", "复制 Markdown")}</MenuItem>}
  </Menu>;
}

export function SkillRow({ skill, t, openDetails, changeEnabled, busy, run }: {
  skill: SkillPresentation; t: Translate; openDetails: () => void; changeEnabled?: (next: boolean) => void; busy?: boolean; run?: Run;
}) {
  const { name, description, controls } = skill;
  return <div style={controls?.enabled === false ? { opacity: 0.65 } : undefined}>
    <PluginHubItem title={name} description={description} icon="plugin" label={run
      ? t(`Details for ${name}`, `查看 ${name} 详情`) : t(`Preview ${name}`, `预览 ${name}`)}
      onDetails={openDetails} actions={run ? [
        <SkillMenu name={name} actions={controls} t={t} run={run} busy={busy} details={openDetails} />,
        controls?.setEnabled && controls.enabled !== undefined && changeEnabled &&
          <Switch aria-label={t(`Enable ${name}`, `启用 ${name}`)} checked={controls.enabled}
            disabled={busy} onChange={event => changeEnabled(event.currentTarget.checked)} />,
      ] : undefined} />
  </div>;
}

export function SkillDetails({ skill, t, close, run, changeEnabled, busy, error, onUninstall, preview = false }: {
  skill: SkillPresentation; t: Translate; close: () => void; run: Run; changeEnabled: (next: boolean) => void;
  busy: boolean; error?: string; onUninstall: Action; preview?: boolean;
}) {
  const { name, description, controls } = skill;
  const [body, setBody] = useState<string>();
  const [readFailed, setReadFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  // Controls are freshly projected by the host. Do not request the same document again
  // when its toggle changes or an operation is pending.
  const read = useRef(controls?.readMarkdown);
  read.current = controls?.readMarkdown;
  const canRead = Boolean(controls?.readMarkdown);
  useEffect(() => {
    let current = true;
    if (canRead) void Promise.resolve().then(() => read.current?.()).then(value => { if (current) setBody(value); },
      () => { if (current) { setBody(undefined); setReadFailed(true); } });
    return () => { current = false; };
  }, [canRead, revision]);
  const [confirmUninstall, setConfirmUninstall] = useState(false);
  const parsed = body === undefined ? undefined : splitSkillDocument(body);
  const summary = parsed?.description || (description !== ">" && description !== "|" ? description : "");
  const headline = /^[a-z\d]+(?:-[a-z\d]+)+$/u.test(name) ? name.split("-").map(part => part[0]!.toUpperCase() + part.slice(1)).join(" ") : name;
  return <Dialog title={headline} onClose={close} className={t("duya-skill-detail", "duya-skill-detail duya-skill-detail--zh")}
    leading={<span className="duya-skill-emblem"><Icon name="plugin" /></span>}
    trailing={<div className="duya-skill-controls">
      {controls?.setEnabled && controls.enabled !== undefined &&
        <Switch aria-label={t(`Enable ${name}`, `启用 ${name}`)} checked={controls.enabled}
          disabled={busy} onChange={event => changeEnabled(event.currentTarget.checked)} />}
      <SkillMenu name={name} actions={controls} markdown={canRead ? body : undefined} t={t} run={run} busy={busy} />
      <IconButton icon="close" label={t("Close", "关闭")} onClick={close} />
    </div>}>
    {summary && <p className="duya-skill-description">{summary}</p>}
    {canRead && <section className="duya-skill-instructions" aria-label={t("Skill instructions", "技能说明")} tabIndex={0}>
      {readFailed ? <>
        <p role="alert">{preview ? t("Preview could not be verified.", "暂无法验证预览。") : t("Unable to read this skill.", "无法读取此技能。")}</p>
        <Button onClick={() => { setReadFailed(false); setBody(undefined); setRevision(value => value + 1); }}>{preview ? t("Retry preview", "重试预览") : t("Retry", "重试")}</Button>
      </> : body === undefined ? <p role="status">{t("Loading skill instructions…", "正在读取技能说明…")}</p>
        : parsed?.body.trim() ? <MarkdownView inert source={parsed.body} /> : <p>{t("This skill has no instructions.", "此技能没有说明。")}</p>}
    </section>}
    {error && <p role="alert">{error}</p>}
    {(controls?.trySkill || controls?.uninstall) && <div className="duya-hub-dialog-actions">
      {confirmUninstall ? <>
        <span>{t(`Move ${name} to the trash?`, `将 ${name} 移到回收站？`)}</span>
        <Button disabled={busy} onClick={() => setConfirmUninstall(false)}>{t("Cancel", "取消")}</Button>
        <Button className="duya-skill-uninstall" disabled={busy} onClick={() => run(onUninstall)}>{t("Confirm uninstall", "确认卸载")}</Button>
      </> : <>
        {controls.uninstall && <Button className="duya-skill-uninstall" disabled={busy} onClick={() => setConfirmUninstall(true)}>{t("Uninstall", "卸载")}</Button>}
        {controls.trySkill && <Button className="duya-hub-primary duya-skill-try" disabled={busy || controls.enabled === false}
          onClick={() => run(controls.trySkill!)}><Icon name="chat" size="sm" />{t("Try skill", "立即试用")}</Button>}
      </>}
    </div>}
  </Dialog>;
}
