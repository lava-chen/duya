import React, { useEffect, useRef, useState } from "react";
import { CodeBlock, MarkdownView } from "@duya/ui/agent";
import { Button, Dialog, Icon, IconButton } from "@duya/ui/primitives";
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from "./attachment-pdf";
import styles from "./coding-attachments.module.css";

interface DocumentSource {
  name: string;
  bytes?: number;
  file?: File;
  read?: () => Promise<ArrayBuffer>;
  zh: boolean;
  compact?: boolean;
}

const fileSize = (bytes?: number) => bytes !== undefined && bytes >= 0 && Number.isFinite(bytes)
  ? bytes < 1024 ? `${bytes} B` : bytes < 1_048_576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1_048_576).toFixed(1)} MB`
  : "";

function CardInfo({ name, details }: { name: string; details: string }) {
  return <span className={styles.documentInfo}><strong title={name}>{name}</strong><small>{details}</small></span>;
}

export function PdfAttachmentCard({ name, bytes, file, read, zh, compact }: DocumentSource) {
  const tile = useRef<HTMLButtonElement>(null);
  const thumb = useRef<HTMLCanvasElement>(null);
  const pageCanvas = useRef<HTMLCanvasElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [preview, setPreview] = useState<{ pdf: PDFDocumentProxy; annotationMode: number }>();
  const [pageCount, setPageCount] = useState<number>();
  const [thumbnailReady, setThumbnailReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const [pageError, setPageError] = useState(false);
  const [page, setPage] = useState(1);
  const canRead = Boolean(file || read);
  const close = () => { setOpen(false); setPreview(undefined); };

  useEffect(() => {
    if (compact || attempt || !canRead || !tile.current) return;
    if (typeof IntersectionObserver === "undefined") { setAttempt(1); return; }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        observer.disconnect();
        setAttempt(value => value || 1);
      }
    }, { rootMargin: "100px" });
    observer.observe(tile.current);
    return () => observer.disconnect();
  }, [attempt, canRead, compact]);

  useEffect(() => {
    if (compact || !attempt || (!file && !read)) return;
    const abort = new AbortController();
    let task: PDFDocumentLoadingTask | undefined;
    setThumbnailReady(false);
    setPageCount(undefined);
    const delay = setTimeout(() => { abort.abort(); void task?.destroy().catch(() => {}); }, 8000);
    void (async () => {
      const bytes = file ? await file.arrayBuffer() : await read!();
      const api = await import("./attachment-pdf");
      if (abort.signal.aborted) return;
      const loaded = await api.loadAttachmentPdf(bytes);
      task = loaded.task;
      if (abort.signal.aborted) return;
      const pdf = await task.promise;
      if (abort.signal.aborted) return;
      setPageCount(pdf.numPages);
      if (thumb.current) {
        await api.renderAttachmentPdfPage(pdf, 1, thumb.current, 76, loaded.annotationMode, abort.signal);
        if (!abort.signal.aborted) setThumbnailReady(true);
      }
    })().catch(() => {}).finally(() => {
      clearTimeout(delay);
      // Keep only the painted thumbnail for long histories, not a live PDF worker.
      void task?.destroy().catch(() => {});
    });
    return () => { clearTimeout(delay); abort.abort(); void task?.destroy().catch(() => {}); };
  }, [attempt, file, read, compact]);

  useEffect(() => {
    if (!open || (!file && !read)) return;
    const abort = new AbortController();
    let task: PDFDocumentLoadingTask | undefined;
    setPreview(undefined);
    setFailed(false);
    const timeout = setTimeout(() => {
      setFailed(true);
      abort.abort();
      void task?.destroy().catch(() => {});
    }, 8000);
    void (async () => {
      const bytes = file ? await file.arrayBuffer() : await read!();
      const api = await import("./attachment-pdf");
      if (abort.signal.aborted) return;
      const loaded = await api.loadAttachmentPdf(bytes);
      task = loaded.task;
      if (abort.signal.aborted) { await task.destroy(); return; }
      const pdf = await task.promise;
      if (!abort.signal.aborted) setPreview({ pdf, annotationMode: loaded.annotationMode });
    })().catch(() => { if (!abort.signal.aborted) setFailed(true); }).finally(() => clearTimeout(timeout));
    return () => { clearTimeout(timeout); abort.abort(); void task?.destroy().catch(() => {}); };
  }, [open, file, read]);

  useEffect(() => {
    if (!open || !preview || !pageCanvas.current) return;
    const canvas = pageCanvas.current;
    const abort = new AbortController();
    setPageError(false);
    void import("./attachment-pdf").then(api => api.renderAttachmentPdfPage(preview.pdf, page, canvas,
      920, preview.annotationMode, abort.signal)).catch(() => { if (!abort.signal.aborted) setPageError(true); });
    return () => abort.abort();
  }, [open, page, preview]);

  const info = ["PDF", pageCount ? (zh ? `${pageCount} 页` : `${pageCount} pages`) : "", fileSize(bytes), file ? (zh ? "模型仅接收文字" : "Text only for model") : ""].filter(Boolean).join(" · ");
  return <>
    <button ref={tile} type="button" className={compact ? styles.sentReference : styles.documentCard} disabled={!canRead}
      aria-label={zh ? `预览 ${name}` : `Preview ${name}`} onClick={() => {
        setPage(1);
        setOpen(true);
        if (!attempt) setAttempt(1);
      }}>
      {compact ? <><Icon name="file" size="sm" /><span title={name}>{name}</span></> : <>
        <span className={styles.pdfThumb} aria-hidden="true">
          {!thumbnailReady && <Icon name="file" />}
          <canvas ref={thumb} hidden={!thumbnailReady} />
        </span>
        <CardInfo name={name} details={info} />
      </>}
    </button>
    {open && <Dialog title={name} onClose={close} className={styles.imageDialog}
      trailing={<IconButton icon="close" label={zh ? "关闭预览" : "Close preview"} onClick={close} />}>
      {failed ? <p role="alert">{zh ? "无法预览 PDF，文件可能已损坏或加密。" : "Cannot preview the PDF. It may be damaged or encrypted."}</p>
      : !preview ? <p role="status">{zh ? "正在加载 PDF…" : "Loading PDF…"}</p> : <>
        <nav className={styles.pdfControls} aria-label={zh ? "PDF 页码" : "PDF pages"}>
          <Button disabled={page <= 1} onClick={() => setPage(value => value - 1)}>{zh ? "上一页" : "Previous"}</Button>
          <output aria-live="polite">{page} / {preview.pdf.numPages}</output>
          <Button disabled={page >= preview.pdf.numPages} onClick={() => setPage(value => value + 1)}>{zh ? "下一页" : "Next"}</Button>
        </nav>
        {pageError && <p role="alert">{zh ? "该页无法渲染。" : "This page could not be rendered."}</p>}
        <canvas key={page} ref={pageCanvas} hidden={pageError} className={styles.pdfPage}
          role="img" aria-label={zh ? `${name} 第 ${page} 页` : `${name}, page ${page}`} />
      </>}
    </Dialog>}
  </>;
}

/** Small, display-only CSV parser. Quoted delimiters and line breaks are literal cell content. */
export function tablePreview(source: string): { rows: string[][]; truncated: boolean } {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false, truncated = false;
  const pushCell = () => {
    if (row.length < 32) row.push(cell);
    else truncated = true;
    cell = "";
  };
  for (let i = 0; i < source.length; i++) {
    const char = source[i]!;
    if (quoted && char === '"' && source[i + 1] === '"') { cell += '"'; i++; }
    else if (char === '"' && (quoted || !cell)) quoted = !quoted;
    else if (!quoted && char === ",") pushCell();
    else if (!quoted && (char === "\n" || char === "\r")) {
      if (char === "\r" && source[i + 1] === "\n") i++;
      pushCell(); rows.push(row); row = [];
      if (rows.length === 100 && i + 1 < source.length) return { rows, truncated: true };
    } else cell += char;
  }
  if (cell || row.length) { pushCell(); rows.push(row); }
  return { rows, truncated };
}

export function TextAttachmentCard({ name, bytes, file, read, zh, compact, excerpt }: DocumentSource & { excerpt?: boolean }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState<string>();
  const [failed, setFailed] = useState(false);
  const chip = useRef<HTMLButtonElement>(null);
  const [visible, setVisible] = useState(false);
  const [snippet, setSnippet] = useState<{ read: DocumentSource["read"]; text: string }>();
  useEffect(() => {
    if (!excerpt || !read || !chip.current || visible) return;
    if (typeof IntersectionObserver === "undefined") { setVisible(true); return; }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { observer.disconnect(); setVisible(true); }
    }, { rootMargin: "120px" });
    observer.observe(chip.current);
    return () => observer.disconnect();
  }, [excerpt, read, visible]);
  useEffect(() => {
    if (!excerpt || !read || !visible) return;
    let live = true;
    void read().then(bytes => {
      const text = new TextDecoder().decode(new Uint8Array(bytes).subarray(0, 1200)).replace(/\s+/gu," ").trim().slice(0, 140);
      if (live) setSnippet({ read, text });
    }).catch(() => {});
    return () => { live = false; };
  }, [excerpt, read, visible]);
  const markdown = /\.(md|markdown)$/i.test(name);
  const csv = /\.csv$/i.test(name);
  const label = csv ? "CSV" : markdown ? "Markdown" : name.split(".").length > 1 ? name.split(".").at(-1)!.toUpperCase().slice(0, 12) : (zh ? "文件" : "File");
  const canRead = Boolean(file || read);
  useEffect(() => {
    if (!open || (!file && !read)) return;
    let live = true;
    setFailed(false); setText(undefined);
    void (file ? file.arrayBuffer() : read!()).then(content => {
      const value = new TextDecoder("utf-8", { fatal: true }).decode(content);
      if (live) setText(value);
    }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [open, file, read]);
  const table = csv && text !== undefined ? tablePreview(text) : undefined;
  const close = () => setOpen(false);
  return <>
    <button ref={chip} type="button" className={compact ? styles.sentReference : styles.documentCard} disabled={!canRead}
      aria-label={zh ? `预览 ${name}` : `Preview ${name}`} onClick={() => setOpen(true)}>
      {compact ? <><Icon name={excerpt ? "chat" : "file"} size="sm" /><span title={name}>
        {(snippet && snippet.read === read && snippet.text) || name}
      </span></> : <>
      <span className={styles.pdfThumb} aria-hidden="true"><Icon name="file" /></span>
      <CardInfo name={name} details={[label, fileSize(bytes), !canRead ? (zh ? "仅附件" : "Attachment only") : ""].filter(Boolean).join(" · ")} />
      </>}
    </button>
    {open && <Dialog title={name} onClose={close} className={styles.imageDialog}
      trailing={<IconButton icon="close" label={zh ? "关闭预览" : "Close preview"} onClick={close} />}>
      {failed ? <p role="alert">{zh ? "附件无法读取。" : "Attachment unavailable."}</p>
      : text === undefined ? <p role="status">{zh ? "正在加载…" : "Loading…"}</p>
      : table ? <div className={styles.csvPreview}>
        {table.truncated && <p>{zh ? "仅预览前 100 行、32 列。" : "Preview limited to 100 rows and 32 columns."}</p>}
        <table aria-label={name}><tbody>{table.rows.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={j}>{cell}</td>)}</tr>)}</tbody></table>
      </div> : markdown ? <MarkdownView source={text} inert /> : <CodeBlock>{text}</CodeBlock>}
    </Dialog>}
  </>;
}
