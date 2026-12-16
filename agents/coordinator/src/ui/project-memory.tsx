import React, { useEffect, useState } from "react";
import { MarkdownView } from "@duya/ui/agent";
import { Button, Dialog, Icon, IconButton, Input } from "@duya/ui/primitives";
import type { JsonValue } from "@duya-ai/protocol";
import type { CoordinatorSessionProjection } from "../presentation.js";
import {
  emptyProjectMemory, memoryNotePath, projectMemoryIndex, projectMemoryLimits as limits, projectMemoryPath,
  validMemoryContent, validMemoryTitle, type MemoryNote, type MemoryProposal,
} from "../project-memory.js";
import form from "./project-brief.module.css";
import styles from "./project-memory.module.css";

type Labels = (en: string, cn: string) => string;
type Category = MemoryNote["category"];
type Entry =
  | { mode: "index" }
  | { mode: "create" }
  | { mode: "review"; item: MemoryProposal }
  | { mode: "view" | "edit" | "forget"; item: MemoryNote };
type Props = {
  project: CoordinatorSessionProjection;
  busy: boolean;
  send: (payload: JsonValue) => Promise<boolean>;
  t: Labels;
};

const empty = { ...emptyProjectMemory, index: projectMemoryIndex(emptyProjectMemory) };

export function ProjectMemory({ project, busy, send, t }: Props) {
  const { notes, proposals, revision, index } = project.projectMemory ?? empty;
  const readOnly = ["FAILED", "TERMINATED", "CANCELLED"].includes(project.status);
  const [selection, setSelection] = useState<(Entry & { revision: number })>();
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [category, setCategory] = useState<Category>("decisions");
  const [pending, setPending] = useState(false);
  const [delayed, setDelayed] = useState(false);
  const categories: Record<Category, string> = {
    decisions: t("Decisions", "决策"), requirements: t("Requirements", "需求"), pitfalls: t("Pitfalls", "易错点"),
  };
  const full = notes.length >= limits.notes;
  const open = (entry: Entry) => {
    const item = "item" in entry ? entry.item : undefined;
    setTitle(item?.title ?? "");
    setContent(item?.content ?? "");
    setCategory(item?.category ?? "decisions");
    setSelection({ ...entry, revision });
    setPending(false); setDelayed(false);
  };
  const close = () => { setSelection(undefined); setPending(false); setDelayed(false); setTitle(""); setContent(""); };
  const stale = Boolean(selection && selection.revision !== revision);
  const disabled = busy || pending || readOnly || stale;
  const saving = selection?.mode === "create" || selection?.mode === "edit";
  const item = selection && "item" in selection ? selection.item : undefined;
  const unchanged = selection?.mode === "edit" && selection.item.title === title.trim()
    && selection.item.content === content.trim() && selection.item.category === category;
  const source = item?.sourceMessageSeq !== undefined && (!("origin" in item) || item.origin === "coordinator")
    ? project.userMessages.find(message => message.sourceMessageSeq === item.sourceMessageSeq)?.message : undefined;
  // Sending queues an actor command; never display an optimistic note before journal confirmation.
  useEffect(() => {
    if (!pending || !selection) return;
    if (selection.revision !== revision) {
      const applied = selection.mode === "review" ? !proposals.some(p => p.id === selection.item.id)
        : selection.mode === "forget" ? !notes.some(n => n.id === selection.item.id)
        : notes.some(n => n.revision > selection.revision && n.title === title.trim() && n.content === content.trim()
          && n.category === category && (selection.mode !== "edit" || selection.item.id === n.id));
      if (applied) close();
      else setPending(false);
      return;
    }
    const timer = setTimeout(() => setDelayed(true), 5000);
    return () => clearTimeout(timer);
  }, [pending, selection, revision, notes, proposals, title, content, category]);
  const submit = async (payload: JsonValue) => {
    if (disabled) return;
    setPending(true);
    if (!await send(payload)) setPending(false);
  };
  const add = t("Add project memory", "添加项目记忆");
  const forget = t("Forget", "忘记");
  const group = (label: string, entries: readonly (MemoryProposal | MemoryNote)[]) => entries.length > 0 && <section key={label}>
    <h4>{label}</h4>
    {entries.map(entry => <button key={entry.id} type="button" className={styles.row}
      title={"origin" in entry ? memoryNotePath(entry.id) : entry.title}
      onClick={() => open("origin" in entry ? { mode: "view", item: entry } : { mode: "review", item: entry })}>
      <Icon name="files" size="sm" /><span>{entry.title}</span>
    </button>)}
  </section>;
  return <details className={styles.folder}>
    <summary><Icon name="folder" size="sm" />{t("Project memory", "项目记忆")} · {notes.length}
      {proposals.length > 0 && <strong>{t(`${proposals.length} for review`, `${proposals.length} 待审核`)}</strong>}
    </summary>
    <div className={styles.line}>
      <button className={styles.row} type="button" title={projectMemoryPath} onClick={() => open({ mode: "index" })}>
        <Icon name="files" size="sm" /><span>MEMORY.md</span>
      </button>
      {!readOnly && <IconButton icon="plus" label={add} disabled={busy || full} onClick={() => open({ mode: "create" })} />}
    </div>
    {full && <p>{t("Forget a memory before adding another.", "已达上限，忘记一条后可继续添加。")}</p>}
    {group(t("For review", "待审核"), proposals)}
    {(Object.keys(categories) as Category[]).map(key => group(categories[key], notes.filter(n => n.category === key)))}
    {selection && <Dialog title={selection.mode === "index" ? projectMemoryPath : selection.mode === "create" ? add :
      selection.mode === "edit" ? t("Edit memory", "编辑记忆") : selection.mode === "forget" ? t("Forget this memory?", "忘记这条记忆？") : item!.title}
      closeLabel={t("Close", "关闭")} onClose={close}>
      <form className={`${form.editor} ${styles.content}`} onSubmit={event => {
        event.preventDefault();
        if (!saving || unchanged || !validMemoryTitle(title) || !validMemoryContent(content) || (selection.mode === "create" && full)) return;
        void submit({ kind: "project.memory.update", revision, title: title.trim(), content: content.trim(), category,
          ...(selection.mode === "edit" ? { id: selection.item.id } : {}) });
      }}>
        {saving ? <>
          <label>{t("Title", "标题")}<Input value={title} disabled={disabled} data-duya-dialog-focus
            onChange={event => setTitle(event.target.value)} /></label>
          <label>{t("Category", "分类")}<select className="duya-select" value={category} disabled={disabled}
            onChange={event => setCategory(event.target.value as Category)}>
            {Object.entries(categories).map(([id, text]) => <option key={id} value={id}>{text}</option>)}
          </select></label>
          <label>{t("Content", "内容")}<textarea className="duya-input" rows={6} value={content} disabled={disabled}
            onChange={event => setContent(event.target.value)} /></label>
          {(title && !validMemoryTitle(title) || content && !validMemoryContent(content)) && <p role="alert">
            {t(`Use plain text: title up to ${limits.title}, content up to ${limits.content} characters.`,
              `请使用有效文本，标题最多 ${limits.title} 字，内容最多 ${limits.content} 字。`)}
          </p>}
          <p>{t("Available to this project only. Does not grant permissions.", "仅用于当前项目，不会授予权限。")}</p>
        </> : stale ? null : selection.mode === "index" ? <MarkdownView inert source={index} />
          : selection.mode === "forget" ? <><strong>{selection.item.title}</strong>
            <p>{t("This removes the active memory, not previous messages or history.", "从当前项目记忆中移除，不删除已有聊天或历史记录。")}</p></>
          : <>
            {selection.mode === "view" && <p className={styles.path}>{memoryNotePath(selection.item.id)}</p>}
            <p>{categories[selection.item.category]} · {selection.mode === "review" ? t("Not yet active", "待审核，尚未生效") :
              selection.item.origin === "user" ? t("User saved", "用户保存") : t("Approved suggestion", "已批准的建议")}</p>
            <MarkdownView inert source={selection.item.content} />
            {source && <details><summary>{t("Source message", "来源消息")}</summary><MarkdownView inert source={source} /></details>}
          </>}
        {stale && !pending && <p role="alert">{t("Memory changed elsewhere. Reopen to refresh.", "项目记忆已有更新，请重新打开。")}</p>}
        {pending && delayed && <p role="status">{t("Waiting for confirmation. You may close this window.", "正在等待确认，可以先关闭窗口。")}</p>}
        <footer className="duya-dialog-footer">
          {selection.mode === "view" && !readOnly && <Button type="button" className={styles.forget} disabled={disabled}
            onClick={() => open({ mode: "forget", item: selection.item })}>{forget}</Button>}
          <Button type="button" onClick={close}>{saving || selection.mode === "forget" ? t("Cancel", "取消") : t("Done", "完成")}</Button>
          {saving && <Button type="submit" className="duya-dialog-primary" disabled={disabled || unchanged || !validMemoryTitle(title) || !validMemoryContent(content)}>{t("Save", "保存")}</Button>}
          {selection.mode === "view" && !readOnly && <Button type="button" disabled={disabled} onClick={() => open({ mode: "edit", item: selection.item })}>{t("Edit", "编辑")}</Button>}
          {selection.mode === "forget" && <Button type="button" disabled={disabled} onClick={() => void submit({kind:"project.memory.delete", revision, id:selection.item.id})}>{forget}</Button>}
          {selection.mode === "review" && !readOnly && (["dismiss", "accept"] as const).map(action =>
            <Button key={action} type="button" className={action === "accept" ? "duya-dialog-primary" : undefined}
              disabled={disabled || (action === "accept" && full)} onClick={() => void submit({kind:"project.memory.decide", revision, id:selection.item.id, action})}>
              {action === "accept" ? t("Approve", "批准") : t("Dismiss", "拒绝")}
            </Button>)}
        </footer>
      </form>
    </Dialog>}
  </details>;
}
