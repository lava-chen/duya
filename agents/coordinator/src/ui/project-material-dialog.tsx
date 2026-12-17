import React, { useEffect, useRef, useState } from "react";
import { Button, Dialog, Input } from "@duya/ui/primitives";
import { contentLimit, documentLimit, fileByteLimit, materialPath, titleLimit, validMaterialContent } from "../project-material.js";
import styles from "./project-brief.module.css";

export async function readMaterial(file: File) {
  if (!/\.(md|txt)$/i.test(file.name) || file.size > fileByteLimit) return;
  const content = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
  if (!validMaterialContent(content)) return;
  return { title: file.name.replace(/\.(md|txt)$/i, ""), content };
}

export function ProjectMaterialDialog({ documents, busy, save, onClose, t }: {
  documents: Readonly<Record<string, string>>;
  busy: boolean;
  save(title: string, content: string): Promise<boolean>;
  onClose(path?: string): void;
  t(en: string, zh: string): string;
}) {
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const path = materialPath(title);
  const taken = path && Object.hasOwn(documents, path);
  const full = Object.keys(documents).length >= documentLimit;
  const valid = path && !taken && !full && validMaterialContent(content);
  const close = () => onClose();
  useEffect(() => {
    if (!pending || !path) return;
    if (taken && documents[path] === content) { onClose(path); return; }
    if (taken || full) { setPending(false); return; }
  }, [pending, path, documents, content, taken, full, onClose]);
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => {
      setError(t("Waiting for confirmation. Check Context before retrying.", "尚未收到确认，请先查看资料列表再重试。"));
      setPending(false);
    }, 10000);
    return () => clearTimeout(timer);
  }, [pending]);
  const load = async (file: File) => {
    setReading(true);
    const input = await readMaterial(file).catch(() => undefined);
    setReading(false);
    if (!input) {
      setError(t("Select a UTF-8 .md or .txt file up to 48 KB and 16,000 characters.", "请选择 UTF-8 编码的 .md 或 .txt 文件，最多 48 KB、16,000 字。"));
      return;
    }
    setTitle(input.title); setContent(input.content); setError("");
  };
  const problem = full ? t("Project document limit reached (32).", "项目文档已达 32 份上限。")
    : taken && !pending ? t("Name already in use.", "该名称已存在，请更换。")
    : title && !path ? t("Use a short name without path separators or special characters.", "请使用简短名称，不含路径和特殊符号。")
    : content && !validMaterialContent(content) ? t("Enter readable text.", "请输入有效文本。") : error;
  return <Dialog title={t("Add project material", "添加项目资料")} closeLabel={t("Close", "关闭")} onClose={close}>
    <form className={styles.editor} onSubmit={async event => {
      event.preventDefault();
      if (!valid || busy || pending || reading) return;
      setPending(true); setError("");
      if (!await save(title, content)) setPending(false);
    }}>
      <label>{t("Name", "资料名称")}
        <Input data-duya-dialog-focus value={title} maxLength={titleLimit} disabled={pending || reading}
          onChange={event => setTitle(event.target.value)} />
      </label>
      <label>{t("Markdown or plain text", "Markdown 或纯文本")}
        <textarea className="duya-input" rows={7} maxLength={contentLimit} disabled={pending || reading} value={content}
          onPaste={event => {
            const field = event.currentTarget;
            if (event.clipboardData.getData("text/plain").length + content.length - (field.selectionEnd - field.selectionStart) > contentLimit) {
              event.preventDefault();
              setError(t("Paste up to 16,000 characters. Nothing was inserted.", "最多 16,000 字，本次未粘贴。"));
            }
          }}
          onChange={event => { setContent(event.target.value); setError(""); }} />
      </label>
      <input hidden type="file" ref={picker} accept=".md,.txt" onChange={event => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (file) void load(file);
      }} />
      {!content && <Button type="button" disabled={pending || reading} onClick={() => picker.current?.click()}>
        {t("Choose .md or .txt file…", "选择 .md 或 .txt 文件…")}
      </Button>}
      <p>{t("Saved as a read-only copy in this project. The model can read it on request. Adding it does not start a task.",
        "只读副本保存在本项目中，模型可按需读取。添加不会启动任务。")}</p>
      {problem && <p role="alert">{problem}</p>}
      <footer className="duya-dialog-footer">
        <Button type="button" onClick={close}>{pending ? t("Close", "关闭") : t("Cancel", "取消")}</Button>
        <Button type="submit" className="duya-dialog-primary" disabled={busy || reading || pending || !valid}>
          {pending ? t("Adding…", "添加中…") : t("Add", "添加")}
        </Button>
      </footer>
    </form>
  </Dialog>;
}
