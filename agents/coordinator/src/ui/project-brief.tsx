import React, { useEffect, useState } from "react";
import { Button, Dialog, IconButton } from "@duya/ui/primitives";
import { goalLimit, instructionLimit, parseProjectBrief, type ProjectBrief } from "../project-brief.js";
import styles from "./project-brief.module.css";

const empty: ProjectBrief = { goal: "", instructions: "", revision: 0 };

export function ProjectBriefSettings({ brief = empty, zh, busy, save }: {
  brief?: ProjectBrief; zh: boolean; busy: boolean; save(value: ProjectBrief): Promise<boolean>;
}) {
  const [draft, setDraft] = useState<ProjectBrief>();
  const [pending, setPending] = useState(false);
  const [delayed, setDelayed] = useState(false);
  const t = (en: string, cn: string) => zh ? cn : en;
  const title = t("Project settings", "项目设置");
  const normalized = draft && parseProjectBrief(draft);
  const conflict = draft && draft.revision !== brief.revision;
  const changed = normalized && (normalized.goal !== brief.goal || normalized.instructions !== brief.instructions);
  // A successful send only means queued. Wait for the actor's durable journal update.
  useEffect(() => {
    if (!pending) return;
    if (conflict) {
      setPending(false);
      if (!changed) setDraft(undefined);
      return;
    }
    const timer = setTimeout(() => setDelayed(true), 5000);
    return () => clearTimeout(timer);
  }, [pending, conflict, changed]);
  const close = () => { setDraft(undefined); setPending(false); setDelayed(false); };
  return <>
    <IconButton icon="settings" label={title} onClick={() => setDraft(brief)} />
    {draft && <Dialog title={title} closeLabel={t("Close", "关闭")} onClose={close}>
      <form className={styles.editor} onSubmit={async event => {
        event.preventDefault();
        if (!normalized || !changed || conflict || pending || busy) return;
        setPending(true);
        setDelayed(false);
        if (!await save(normalized)) setPending(false);
      }}>
        <label>{t("Project goal", "项目目标")}
          <textarea className="duya-input" data-duya-dialog-focus rows={2} maxLength={goalLimit}
            value={draft.goal} disabled={pending} onChange={event => setDraft({ ...draft, goal: event.target.value })} />
        </label>
        <label>{t("Standing instructions", "长期指令")}
          <textarea className="duya-input" rows={5} maxLength={instructionLimit}
            value={draft.instructions} disabled={pending} onChange={event => setDraft({ ...draft, instructions: event.target.value })} />
        </label>
        <p>{t("Shared with the Coordinator and future Worker assignments in this project. Saving does not start work or grant access.",
          "仅用于本项目的协调者和后续 Worker 任务。保存不会启动任务或授予权限。")}</p>
        {conflict && !pending && <p role="alert">{t("Settings changed elsewhere. Reopen to edit the latest version.", "项目设置已在别处修改，请重新打开后编辑。")}</p>}
        {!normalized && <p role="alert">{t("Remove unsupported control characters.", "请删除不受支持的控制字符。")}</p>}
        {pending && delayed && <p role="status">{t("Waiting for the project to confirm. You can close this window.", "正在等待项目确认，可以先关闭此窗口。")}</p>}
        <footer className="duya-dialog-footer">
          <Button type="button" onClick={close}>{pending ? t("Close", "关闭") : t("Cancel", "取消")}</Button>
          <Button type="submit" className="duya-dialog-primary" disabled={busy || pending || !changed || conflict}>
            {pending ? t("Saving…", "保存中…") : t("Save", "保存")}
          </Button>
        </footer>
      </form>
    </Dialog>}
  </>;
}
