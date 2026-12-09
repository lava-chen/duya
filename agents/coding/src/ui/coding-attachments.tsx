import React, { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Button, Dialog, Icon, IconButton } from "@duya/ui/primitives";
import type { HostAttachmentPort } from "@duya/ui";
import type { AttachmentOrigin, ContentBlock } from "../protocol.js";
import { useUiLocale } from "./workbench/runtime/locale";
import styles from "./coding-attachments.module.css";
import { PdfAttachmentCard, TextAttachmentCard } from "./document-attachment-card";

export type CodingAttachmentDraft = { key: string; file: File; mimeType: string; name: string; origin: AttachmentOrigin };
export const CodingAttachments = createContext<HostAttachmentPort | undefined>(undefined);
const LIMIT = 2 * 1_048_576;
const PDF_MIME = "application/pdf";
export const attachmentAccept = "image/png,image/jpeg,application/pdf,.pdf,text/plain,.txt,.md,.log,.csv,.json,.yaml,.yml,.toml,.ts,.tsx,.js,.rs,.py";
const localUri = "duya-attachment:";

export function isLocalAttachment(block: ContentBlock): block is Extract<ContentBlock, { type: "blob_ref" }> {
  return block.type === "blob_ref" && block.uri.startsWith(localUri) && /^[0-9a-f]{64}$/.test(block.uri.slice(localUri.length));
}

export function appendAttachments(current: readonly CodingAttachmentDraft[], files: readonly File[], zh: boolean, origin: AttachmentOrigin = { kind: "local_file" }): CodingAttachmentDraft[] {
  const added = files.map(file => {
    const mimeType = file.type === "image/png" || file.type === "image/jpeg" ? file.type
      : /\.(?:png)$/i.test(file.name) && !file.type ? "image/png"
      : /\.(?:jpe?g)$/i.test(file.name) && !file.type ? "image/jpeg"
      : file.type === PDF_MIME || ((!file.type || file.type === "application/octet-stream") && /\.pdf$/i.test(file.name)) ? PDF_MIME
      : file.type === "text/plain" || /\.(?:txt|md|log|csv|json|ya?ml|toml|ts|tsx|js|rs|py)$/i.test(file.name)
        ? "text/plain" : "";
    if (!mimeType || !file.size || file.size > (mimeType === "text/plain" ? 65_536 : 1_048_576)) {
      throw new Error(zh ? "仅支持 1 MiB 以下的 PNG、JPEG、PDF 或 64 KiB 以下的 UTF-8 文本。"
        : "Use a PNG, JPEG, or PDF up to 1 MiB, or UTF-8 text up to 64 KiB.");
    }
    const name = file.name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ").slice(0, 160) || "attachment";
    return { key: globalThis.crypto.randomUUID(), file, mimeType, name, origin };
  });
  const next = [...current, ...added];
  if (next.length > 4 || next.reduce((size, entry) => size + entry.file.size, 0) > LIMIT) {
    throw new Error(zh ? "每条消息最多 4 个附件，合计不超过 2 MiB。" : "Attach up to 4 files totaling at most 2 MiB.");
  }
  return next;
}

function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

export async function prepareCodingAttachments(drafts: readonly CodingAttachmentDraft[], zh = false) {
  const pdfText = new Map<string, Uint8Array>();
  for (const draft of drafts) {
    if (draft.mimeType !== PDF_MIME) continue;
    try { pdfText.set(draft.key, await (await import("./attachment-pdf")).extractAttachmentPdf(draft.file, zh)); }
    catch (cause) {
      const detail = cause instanceof Error ? cause.message : (zh ? "无法读取 PDF 文字" : "Could not extract PDF text");
      throw new Error(`${draft.name}: ${detail}`);
    }
  }
  return pdfText;
}

export async function uploadCodingAttachments(
  port: HostAttachmentPort | undefined, actorId: string, drafts: readonly CodingAttachmentDraft[],
  prepared?: ReadonlyMap<string, Uint8Array>, zh = false,
): Promise<Extract<ContentBlock, { type: "blob_ref" }>[]> {
  if (!drafts.length) return [];
  if (!port) throw new Error("The connected host does not support attachments.");
  const extracted = prepared ?? await prepareCodingAttachments(drafts, zh);
  const put = async (mime: string, data: ArrayBuffer) => {
    const result = await port.put(actorId, mime, toBase64(data));
    if (!/^[0-9a-f]{64}$/.test(result.id) || result.mimeType !== mime || result.bytes !== data.byteLength) {
      throw new Error("The attachment was not saved correctly.");
    }
    return result;
  };
  const blocks: Extract<ContentBlock, { type: "blob_ref" }>[] = [];
  for (const draft of drafts) {
    const text = extracted.get(draft.key);
    if (draft.mimeType === PDF_MIME && !text?.byteLength) throw new Error("PDF has no extractable text.");
    const original = await put(draft.mimeType, await draft.file.arrayBuffer());
    // Model providers, including older workers, receive only the actor-scoped
    // text snapshot. The original PDF is referenced exclusively by the UI.
    const result = text ? await put("text/plain", Uint8Array.from(text).buffer) : original;
    blocks.push({ type: "blob_ref", uri: localUri + result.id, sha256: result.id,
      name: draft.name, attachmentOrigin: draft.origin, mimeType: result.mimeType, bytes: result.bytes,
      ...(text && { pdfPreview: { sha256: original.id, bytes: original.bytes } }) });
  }
  return blocks;
}

type AttachmentDraftState = { drafts: readonly CodingAttachmentDraft[]; error?: string };
type AttachmentDraftPort = {
  byScope: Readonly<Record<string, AttachmentDraftState>>;
  add(scope: string, files: readonly File[], origin?: AttachmentOrigin): void;
  remove(scope: string, key: string): void;
  selection?: { owner: string; text: string; top: number };
  clearSelection(): void;
};
export const CodingAttachmentDrafts = createContext<AttachmentDraftPort | undefined>(undefined);

export function CodingAttachmentDraftProvider({ children, locale }: { children: ReactNode; locale: string }) {
  const [byScope, setByScope] = useState<Record<string, AttachmentDraftState>>({});
  const [selection, setSelection] = useState<AttachmentDraftPort["selection"]>();
  const host = useContext(CodingAttachments);
  useEffect(() => {
    if (!host) return;
    const ownerFor = (node: Node | null) => (node?.nodeType === Node.ELEMENT_NODE ? node as Element : node?.parentElement)
      ?.closest<HTMLElement>("[data-duya-attachment-selection]");
    const changed = () => {
      const picked = window.getSelection();
      const owner = ownerFor(picked?.anchorNode ?? null);
      if (!owner || !picked?.rangeCount || picked.isCollapsed || ownerFor(picked.focusNode) !== owner) {
        setSelection(undefined);
        return;
      }
      const range = picked.getRangeAt(0);
      const clone = range.cloneContents();
      const hiddenElements = clone.querySelectorAll("[aria-hidden='true']");
      hiddenElements.forEach(hidden => hidden.remove());
      const text = owner.dataset.duyaSelectionKind === "workspace_selection" ? (clone.textContent ?? "") : picked.toString();
      const top = typeof range.getBoundingClientRect === "function"
        ? Math.max(0, range.getBoundingClientRect().top - owner.getBoundingClientRect().top) : 0;
      setSelection(text.trim() ? { owner: owner.dataset.duyaAttachmentSelection!, text, top } : undefined);
    };
    document.addEventListener("selectionchange", changed);
    return () => document.removeEventListener("selectionchange", changed);
  }, [host]);
  const api: AttachmentDraftPort = {
    byScope, selection,
    clearSelection: () => setSelection(undefined),
    add(scope, files, origin) {
      if (!files.length) return;
      setByScope(current => {
        const drafts = current[scope]?.drafts ?? [];
        try { return { ...current, [scope]: { drafts: appendAttachments(drafts, files, locale.startsWith("zh"), origin) } }; }
        catch (error) { return { ...current, [scope]: { drafts, error: error instanceof Error ? error.message : String(error) } }; }
      });
    },
    remove(scope, key) {
      setByScope(current => ({ ...current, [scope]: { drafts: (current[scope]?.drafts ?? []).filter(item => item.key !== key) } }));
    },

  };
  return <CodingAttachmentDrafts.Provider value={api}>{children}</CodingAttachmentDrafts.Provider>;
}

export function AttachableSelection({ children, actorId, name, origin }: {
  children: ReactNode; actorId: string; name: string; origin: AttachmentOrigin;
}) {
  const port = useContext(CodingAttachments);
  const drafts = useContext(CodingAttachmentDrafts);
  const zh = useUiLocale().startsWith("zh");
  const owner = useId();
  const selected = drafts?.selection;
  return <div className={styles.selectable}>
    <div data-duya-attachment-selection={owner} data-duya-selection-kind={origin.kind}>{children}</div>
    {port && drafts && selected?.owner === owner && <Button style={{ insetBlockStart: selected.top }}
      className={styles.selectionAction} onMouseDown={event => event.preventDefault()} onClick={() => {
        drafts.add(actorId, [new File([selected.text], name, { type: "text/plain" })], origin);
        window.getSelection()?.removeAllRanges();
        drafts.clearSelection();
      }}><Icon name="attach" size="sm" /> {zh ? "附上选中内容" : "Attach selection"}</Button>}
  </div>;
}

function Preview({ file, name }: { file: File; name: string }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    if (typeof URL.createObjectURL !== "function") return;
    const objectUrl = URL.createObjectURL(file);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [file]);
  return url ? <img className={styles.thumb} src={url} alt={name} draggable={false} /> : <Icon name="file" />;
}

export function DraftAttachments({ drafts, remove, disabled }: {
  drafts: readonly CodingAttachmentDraft[]; remove(key: string): void; disabled?: boolean;
}) {
  const zh = useUiLocale().startsWith("zh");
  if (!drafts.length) return null;
  return <div className={styles.drafts} aria-label={zh ? "待发送附件" : "Draft attachments"}>
    {drafts.map(draft => <div className={styles.draftItem} key={draft.key}>
      {draft.mimeType === PDF_MIME
        ? <PdfAttachmentCard name={draft.name} bytes={draft.file.size} file={draft.file} zh={zh} />
        : draft.mimeType.startsWith("image/") ? <Preview file={draft.file} name={draft.name} />
          : <TextAttachmentCard name={draft.name} bytes={draft.file.size} file={draft.file} zh={zh} />}
      <span className={styles.draftRemove}>
        <IconButton icon="close" disabled={disabled} label={zh ? "移除 " + draft.name : "Remove " + draft.name} onClick={() => remove(draft.key)} />
      </span>
    </div>)}
  </div>;
}

type SavedAttachment = Extract<ContentBlock, { type: "blob_ref" }>;

export function isPreviewableImage(reference: SavedAttachment): boolean {
  return reference.mimeType === "image/png" || reference.mimeType === "image/jpeg";
}

export function ConversationAttachments({ actorId, attachments, hasText }: {
  actorId: string; attachments: readonly SavedAttachment[]; hasText: boolean;
}) {
  const zh = useUiLocale().startsWith("zh");
  if (!attachments.length) return null;
  return <div className={styles.imageStrip} data-before-text={hasText} role="group"
    aria-label={zh ? "消息附件" : "Message attachments"}>
    {attachments.map((reference, index) => isPreviewableImage(reference)
      ? <ConversationImage key={`${actorId}:${reference.uri}:${reference.mimeType}:${index}`} actorId={actorId} reference={reference} />
      : <ConversationDocument key={`${actorId}:${reference.uri}:${reference.mimeType}:${index}`} actorId={actorId} reference={reference} />)}
  </div>;
}

function ConversationImage({ actorId, reference }: { actorId: string; reference: SavedAttachment }) {
  const zh = useUiLocale().startsWith("zh");
  const port = useContext(CodingAttachments);
  const tile = useRef<HTMLButtonElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [holding, setHolding] = useState<{ port: HostAttachmentPort; url: string }>();
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const name = reference.name || (zh ? "图片" : "Image");
  const src = holding && holding.port === port ? holding.url : undefined;

  useEffect(() => {
    if (!port || attempt || !tile.current) return;
    if (typeof IntersectionObserver === "undefined") {
      setAttempt(1);
      return;
    }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        observer.disconnect();
        setAttempt(current => current || 1);
      }
    }, { rootMargin: "160px" });
    observer.observe(tile.current);
    return () => observer.disconnect();
  }, [attempt, port]);

  useEffect(() => {
    if (!port || !attempt || !isLocalAttachment(reference) || !isPreviewableImage(reference)) return;
    let disposed = false;
    let release: (() => void) | undefined;
    setFailed(false);
    setHolding(undefined);
    const id = reference.uri.slice(localUri.length);
    void port.get(actorId, id).then(result => {
      if (disposed) return;
      if (result.id !== id || result.mimeType !== reference.mimeType || result.bytes < 1 || result.bytes > 1_048_576 ||
          result.base64.length > Math.ceil(1_048_576 / 3) * 4) throw new Error("Unsupported attachment");
      const decoded = atob(result.base64);
      if (decoded.length !== result.bytes) throw new Error("Invalid image snapshot");
      if (typeof URL.createObjectURL !== "function") {
        setHolding({ port, url: `data:${result.mimeType};base64,${result.base64}` });
        return;
      }
      const url = URL.createObjectURL(new Blob([Uint8Array.from(decoded, char => char.charCodeAt(0))], { type: result.mimeType }));
      release = () => URL.revokeObjectURL(url);
      setHolding({ port, url });
    }).catch(() => { if (!disposed) { setFailed(true); setOpen(false); } });
    return () => { disposed = true; release?.(); };
  }, [actorId, attempt, port, reference.uri, reference.mimeType]);

  return <>
    <button ref={tile} type="button" className={styles.imageTile}
      aria-label={zh ? `预览 ${name}` : `Preview ${name}`}
      title={failed ? (zh ? `${name} · 预览加载失败，点击重试` : `${name} · Preview unavailable, click to retry`) : name}
      aria-busy={Boolean(port && attempt && !src && !failed)} disabled={!port}
      onClick={() => { setOpen(true); if (failed || !attempt) setAttempt(value => value + 1); }}>
      {src && !failed ? <img src={src} alt="" draggable={false} decoding="async" onError={() => {
        setFailed(true);
        setOpen(false);
      }} /> : <Icon name="file" />}
    </button>
    {open && src && !failed && <Dialog title={name} onClose={() => setOpen(false)} className={styles.imageDialog}
      trailing={<IconButton icon="close" label={zh ? "关闭预览" : "Close preview"} onClick={() => setOpen(false)} />}>
      <img src={src} alt={name} draggable={false} />
    </Dialog>}
  </>;
}

function ConversationDocument({ actorId, reference }: { actorId: string; reference: SavedAttachment }) {
  const zh = useUiLocale().startsWith("zh");
  const port = useContext(CodingAttachments);
  const pdf = reference.pdfPreview;
  const previewId = pdf?.sha256 ?? reference.uri.slice(localUri.length);
  const mimeType = pdf ? PDF_MIME : reference.mimeType;
  const read = useCallback(async () => {
    if (!port || !/^[0-9a-f]{64}$/.test(previewId)) throw new Error("Attachment unavailable");
    const result = await port.get(actorId, previewId);
    const limit = mimeType === PDF_MIME ? 1_048_576 : 65_536;
    if (result.id !== previewId || result.mimeType !== mimeType || result.bytes < 1 || result.bytes > limit
        || result.base64.length > Math.ceil(limit / 3) * 4) throw new Error("Unsupported attachment");
    const bytes = Uint8Array.from(atob(result.base64), byte => byte.charCodeAt(0));
    if (bytes.length !== result.bytes) throw new Error("Invalid attachment snapshot");
    return bytes.buffer;
  }, [actorId, port, previewId, mimeType]);
  const name = reference.name ?? (zh ? "附件" : "Attachment");
  if (pdf) return <PdfAttachmentCard name={name} bytes={pdf.bytes} read={port ? read : undefined} zh={zh} />;
  return <TextAttachmentCard name={name} bytes={reference.bytes}
    read={port && reference.mimeType === "text/plain" ? read : undefined} zh={zh} />;
}
