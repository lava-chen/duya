import React, { createContext, useContext, useEffect, useState } from "react";
import type { SessionPort } from "@duya/plugin/session";
import { PdfAttachmentCard, tablePreview } from "./document-attachment-card";
import { Button, Dialog, Icon, IconButton, ImageLightbox, Menu, MenuItem, MenuSeparator, type IconName } from "@duya/ui/primitives";
import { createPortal } from "react-dom";
import styles from "./artifact-reference.module.css";

export const ArtifactReader = createContext<SessionPort["readWorkspaceArtifact"]>(undefined);
export const LocalArtifactActions = createContext<((actorId: string, entryId: string, action: "open" | "reveal") => Promise<unknown>) | undefined>(undefined);

type Format = { type: "image" | "video" | "audio" | "html" | "csv" | "pdf" | "file"; mime: string };
export function artifactFormat(path: string, bytes: Uint8Array): Format {
  const ext = path.split(".").at(-1)?.toLowerCase();
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
  if (ext === "png" && [137,80,78,71,13,10,26,10].every((n,i) => bytes[i] === n)) return { type:"image", mime:"image/png" };
  if ((ext === "jpg" || ext === "jpeg") && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return { type:"image",mime:"image/jpeg" };
  if (ext === "webp" && ascii(0,4) === "RIFF" && ascii(8,12) === "WEBP") return {type:"image",mime:"image/webp"};
  if (ext === "svg" && /^(?:\s|<\?xml[^>]*\?>|<!--[\s\S]*?-->)*<svg(?:\s|>)/i.test(new TextDecoder().decode(bytes.subarray(0, 2048)))) return {type:"image",mime:"image/svg+xml"};
  if (ext === "mp4" && ascii(4,8) === "ftyp") return {type:"video",mime:"video/mp4"};
  if (ext === "webm" && [26,69,223,163].every((n,i) => bytes[i] === n)) return {type:"video",mime:"video/webm"};
  if (ext === "wav" && ascii(0,4) === "RIFF" && ascii(8,12) === "WAVE") return {type:"audio",mime:"audio/wav"};
  if (ext === "mp3" && (ascii(0,3) === "ID3" || bytes[0] === 255 && (bytes[1]! & 224) === 224)) return {type:"audio",mime:"audio/mpeg"};
  if (ext === "html" || ext === "htm") return {type:"html",mime:"application/octet-stream"};
  if (ext === "pdf" && ascii(0,5) === "%PDF-") return {type:"pdf",mime:"application/octet-stream"};
  if (ext === "csv") return {type:"csv",mime:"application/octet-stream"};
  return {type:"file",mime:"application/octet-stream"};
}

const HTML_TAGS = new Set("a article b blockquote br caption code dd div dl dt em h1 h2 h3 h4 h5 h6 hr i li main ol p pre s section small span strong sub sup table tbody td th thead tr u ul".split(" "));
const HTML_DROP = new Set(["script","style","iframe","object","embed","svg","math","form","template","noscript"]);
export function staticArtifactHtml(source: string): string {
  const input = document.createElement("template");
  input.innerHTML = source;
  const output = document.createElement("template");
  function append(from: Node, into: ParentNode, depth: number) {
    if (depth > 64) return;
    if (from.nodeType === 3) { into.append(document.createTextNode(from.textContent ?? "")); return; }
    if (!(from instanceof Element)) return;
    const tag = from.localName;
    if (HTML_DROP.has(tag)) return;
    // Do not preserve URLs, links, scripts, style or event handlers in a chat preview.
    const to = HTML_TAGS.has(tag) ? document.createElement(tag === "a" ? "span" : tag) : null;
    if (to) into.append(to);
    for (const node of from.childNodes) append(node, to ?? into, depth + 1);
  }
  for (const node of input.content.childNodes) append(node, output.content, 0);
  return '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; base-uri \'none\'; form-action \'none\'"><body>' + output.innerHTML;
}

export function csvSample(raw: string): string[][] {
  return tablePreview(raw).rows.slice(0, 10).map(row => row.slice(0, 8).map(cell => cell.slice(0, 160)));
}

type ArtifactProps = {
  read: NonNullable<SessionPort["readWorkspaceArtifact"]>; actorId: string; entryId: string; path: string;
  label: string; inlineImage: boolean; zh: boolean; standalone?: boolean; localWorkspace?: boolean;
};

function filePresentation(filename: string, zh: boolean): { detail: string; icon: IconName; nativeOpen: boolean; sheet?: boolean } {
  const extension = filename.includes(".") ? filename.split(".").at(-1)?.toLowerCase() : undefined;
  if (extension && ["csv","xls","xlsx","ods"].includes(extension)) {
    return {detail: extension === "csv" ? "CSV" : extension === "ods" ? "ODS" : "Excel",
      icon: "spreadsheet", nativeOpen: true, sheet: true};
  }
  if (extension === "tex") return {detail: zh ? "LaTeX 文档" : "LaTeX document", icon: "file", nativeOpen: true};
  if (extension && ["png","jpg","jpeg","svg","webp"].includes(extension)) return {detail: zh ? "图片" : "Image", icon: "image", nativeOpen: true};
  if (extension && ["mp4","webm"].includes(extension)) return {detail: zh ? "视频" : "Video", icon: "video", nativeOpen: true};
  if (extension && ["mp3","wav"].includes(extension)) return {detail: zh ? "音频" : "Audio", icon: "audio", nativeOpen: true};
  return {detail: extension?.toUpperCase() || (zh ? "文件" : "File"), icon:"document",
    nativeOpen: !!extension && ["pdf","docx","odt","pptx","odp","txt","md"].includes(extension)};
}

export function ArtifactReferenceItem(props: ArtifactProps) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const native = useContext(LocalArtifactActions);
  if (props.inlineImage) return <ArtifactCard {...props} />;
  const { actorId, entryId, standalone, zh } = props;
  const filename = props.path.split("/").at(-1) ?? props.path;
  const format = filePresentation(filename, zh);
  const useNative = props.localWorkspace ? native : undefined;
  const perform = async (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true); setFailed(false);
    try { await action(); } catch { setFailed(true); } finally { setBusy(false); }
  };
  const download = () => void perform(async () => {
    const bytes = await props.read(actorId, entryId);
    const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: "application/octet-stream" }));
    try {
      const link = document.createElement("a"); link.href = url; link.download = filename;
      document.body.append(link); link.click(); link.remove();
    } finally { setTimeout(() => URL.revokeObjectURL(url), 30_000); }
  });
  const dialog = open && createPortal(<Dialog title={filename} onClose={() => setOpen(false)}>
    <ArtifactCard {...props} standalone autoLoad />
  </Dialog>, document.body);
  if (!standalone) return <>
    <button type="button" className={styles.inlineReference} onClick={() => setOpen(true)}>
      <Icon name={format.icon} size="sm" />{props.label || filename}
    </button>{dialog}
  </>;
  return <div className={styles.deliveryRow} data-duya-artifact="reference" data-block="true">
    <span className={styles.fileGlyph} data-sheet={format.sheet || undefined}><Icon name={format.icon}/></span>
    <span className={styles.fileInfo}><span title={filename}>{filename}</span><small>{format.detail}</small></span>
    <Menu label={zh ? `打开 ${filename}` : `Open ${filename}`} placement="bottom-end" triggerClassName={styles.openMenu}
      trigger={<>{zh ? "打开" : "Open"}<Icon name="chevronDown" size="sm" /></>}>
      {useNative && format.nativeOpen && <MenuItem onClick={() => void perform(() => useNative(actorId, entryId, "open"))}>
        {zh ? "用默认应用打开" : "Open in default app"}
      </MenuItem>}
      <MenuItem onClick={() => { setFailed(false); setOpen(true); }}>{zh ? "在 Duya 预览" : "Preview in Duya"}</MenuItem>
      <MenuSeparator />
      {useNative && <MenuItem onClick={() => void perform(() => useNative(actorId, entryId, "reveal"))}>
        {zh ? "在文件管理器中显示" : "Show in file manager"}
      </MenuItem>}
      <MenuItem onClick={download}>{zh ? "下载副本" : "Download copy"}</MenuItem>
    </Menu>
    {failed && <span role="status" className={styles.actionError}>{zh ? "无法完成操作，请检查文件和权限。" : "Could not complete this action. Check file access."}</span>}
    {dialog}
  </div>;
}

function ArtifactCard({ read, actorId, entryId, path, label, inlineImage, zh, standalone, autoLoad }: ArtifactProps & { autoLoad?: boolean }) {
  const filename = path.split("/").at(-1) ?? path;
  const [load,setLoad] = useState(Boolean(autoLoad || inlineImage && /\.(png|jpe?g|svg|webp)$/i.test(path)));
  const [data,setData] = useState<{url: string; format: Format; sample?: string; pdf?: File}>();
  const [failed,setFailed] = useState(false);
  const [lightboxOpen,setLightboxOpen] = useState(false);
  useEffect(() => {
    if (!load) return;
    const abort = new AbortController();
    let url: string | undefined;
    void read(actorId, entryId, abort.signal).then(bytes => {
      if (abort.signal.aborted) return;
      const format = artifactFormat(path, bytes);
      // HTML and arbitrary files are downloadable as octet-stream, never navigated to.
      url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: format.mime }));
      const preview = (format.type === "html" || format.type === "csv")
        ? new TextDecoder().decode(bytes.subarray(0, 64 * 1024)) : undefined;
      const pdf = format.type === "pdf" ? new File([new Uint8Array(bytes)], filename, {type:"application/pdf"}) : undefined;
      setData({url,format,pdf,sample:format.type === "html" && preview != null ? staticArtifactHtml(preview) : preview});
    }).catch(() => { if (!abort.signal.aborted) setFailed(true); });
    return () => { abort.abort(); if (url) URL.revokeObjectURL(url); };
  }, [actorId, entryId, filename, load, path, read]);
  const ext = filename.split(".").at(-1);
  const detail = ext && ext !== filename ? (/^tex$/i.test(ext) ? (zh ? "LaTeX 文档" : "LaTeX document") : ext.toUpperCase())
    : (zh ? "文件" : "File");
  if (inlineImage && data?.format.type === "image") {
    const title = label || filename;
    return <span className={styles.inlineImage} data-duya-artifact="image">
      {label && <span className={styles.inlineImageCaption}>{label}</span>}
      <span className={styles.inlineImageFrame}>
        <img
          src={data.url}
          alt={title}
          loading="lazy"
          className={styles.inlineImageImg}
          onClick={() => setLightboxOpen(true)}
        />
        <span className={styles.inlineImageActions}>
          <IconButton
            icon="maximize"
            label={zh ? `放大 ${title}` : `Expand ${title}`}
            onClick={() => setLightboxOpen(true)}
          />
          <a
            href={data.url}
            download={filename}
            className={styles.inlineImageActionLink}
            aria-label={zh ? `下载 ${filename}` : `Download ${filename}`}
          >
            <Icon name="arrowDown" size="sm" />
          </a>
        </span>
      </span>
      {lightboxOpen && createPortal(
        <ImageLightbox
          src={data.url}
          alt={title}
          onClose={() => setLightboxOpen(false)}
          closeLabel={zh ? "关闭预览" : "Close preview"}
        />,
        document.body,
      )}
    </span>;
  }
  return <span className={styles.card} data-block={standalone || undefined} data-duya-artifact={data?.format.type ?? "reference"}>
    {!inlineImage && <span className={styles.header}>
      <span className={styles.fileGlyph}><Icon name="file" /></span>
      <span className={styles.fileInfo}>
        <span title={filename}>{filename}</span><small>{detail}{label && label !== filename ? " · " + label : ""}</small>
      </span>
      {!load && <Button type="button" tone="neutral" shape="pill" onClick={() => setLoad(true)}>{zh ? "打开产物" : "Open artifact"}</Button>}
      {data && <a href={data.url} download={filename}>{zh ? "下载" : "Download"}</a>}
    </span>}
    {inlineImage && <span className={styles.title}>{label || filename}</span>}
    {failed ? <span role="status">{zh ? "无法读取产物：文件不存在、不可访问或超过 16 MiB。" : "Artifact unavailable: missing, inaccessible, or larger than 16 MiB."}</span>
      : !load ? (inlineImage ? <button type="button" onClick={() => setLoad(true)}>{zh ? "打开产物" : "Open artifact"}</button> : null)
      : !data ? <span role="status">{zh ? "读取中…" : "Loading…"}</span>
      : <>
          {data.format.type === "image" && <img src={data.url} alt={label || filename} loading="lazy" className={styles.cardImage} />}
          {data.format.type === "video" && <video aria-label={label || filename} src={data.url} controls playsInline preload="metadata" />}
          {data.format.type === "audio" && <audio aria-label={label || filename} src={data.url} controls preload="metadata" />}
          {data.pdf && <PdfAttachmentCard name={filename} file={data.pdf} bytes={data.pdf.size} zh={zh} />}
          {data.format.type === "html" && <iframe title={label || filename} sandbox="" srcDoc={data.sample} />}
          {data.format.type === "csv" && <span className={styles.csv} role="table" aria-label={label || filename}>
            {csvSample(data.sample ?? "").map((row,i)=><span role="row" key={i}>{row.map((cell,j)=><span role="cell" key={j}>{cell}</span>)}</span>)}
          </span>}
          {inlineImage && <a href={data.url} download={filename}>{zh ? "下载" : "Download"}</a>}
        </>}
  </span>;
}
