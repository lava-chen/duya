import React, { createContext, useContext, useEffect, useId, useState, type ReactNode } from "react";
import { Button, Icon, IconButton } from "@duya/ui/primitives";
import type { HostAttachmentPort } from "@duya/ui";
import type { AttachmentOrigin, ContentBlock } from "@duya/ai/schema";
import { useUiLocale } from "./workbench/runtime/locale";
import styles from "./coding-attachments.module.css";

export type CodingAttachmentDraft = { key: string; file: File; mimeType: string; name: string; origin: AttachmentOrigin };
export const CodingAttachments = createContext<HostAttachmentPort | undefined>(undefined);
const LIMIT = 2 * 1_048_576;
export const attachmentAccept = "image/png,image/jpeg,text/plain,.txt,.md,.log,.csv,.json,.yaml,.yml,.toml,.ts,.tsx,.js,.rs,.py";
const localUri = "duya-attachment:";

export function isLocalAttachment(block: ContentBlock): block is Extract<ContentBlock, { type: "blob_ref" }> {
  return block.type === "blob_ref" && block.uri.startsWith(localUri) && /^[0-9a-f]{64}$/.test(block.uri.slice(localUri.length));
}

export function appendAttachments(current: readonly CodingAttachmentDraft[], files: readonly File[], zh: boolean, origin: AttachmentOrigin = { kind: "local_file" }): CodingAttachmentDraft[] {
  const added = files.map(file => {
    const mimeType = file.type === "image/png" || file.type === "image/jpeg" ? file.type
      : /\.(?:png)$/i.test(file.name) && !file.type ? "image/png"
      : /\.(?:jpe?g)$/i.test(file.name) && !file.type ? "image/jpeg"
      : file.type === "text/plain" || /\.(?:txt|md|log|csv|json|ya?ml|toml|ts|tsx|js|rs|py)$/i.test(file.name)
        ? "text/plain" : "";
    if (!mimeType || !file.size || file.size > (mimeType === "text/plain" ? 65_536 : 1_048_576)) {
      throw new Error(zh ? "仅支持 1 MiB 以下的 PNG、JPEG 或 64 KiB 以下的 UTF-8 文本。"
        : "Use a PNG or JPEG up to 1 MiB, or UTF-8 text up to 64 KiB.");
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

export async function uploadCodingAttachments(
  port: HostAttachmentPort | undefined, actorId: string, drafts: readonly CodingAttachmentDraft[],
): Promise<Extract<ContentBlock, { type: "blob_ref" }>[]> {
  if (!drafts.length) return [];
  if (!port) throw new Error("The connected host does not support attachments.");
  const blocks: Extract<ContentBlock, { type: "blob_ref" }>[] = [];
  for (const draft of drafts) {
    const result = await port.put(actorId, draft.mimeType, toBase64(await draft.file.arrayBuffer()));
    if (!/^[0-9a-f]{64}$/.test(result.id) || result.mimeType !== draft.mimeType || result.bytes !== draft.file.size) {
      throw new Error("The attachment was not saved correctly.");
    }
    blocks.push({ type: "blob_ref", uri: localUri + result.id, sha256: result.id,
      name: draft.name, attachmentOrigin: draft.origin, mimeType: result.mimeType, bytes: result.bytes });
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
    {drafts.map(draft => <div className={styles.chip} key={draft.key}>
      {draft.mimeType.startsWith("image/") ? <Preview file={draft.file} name={draft.name} /> : <Icon name="file" />}
      <span title={draft.name}>{draft.name}</span>
      <IconButton icon="close" disabled={disabled} label={zh ? "移除 " + draft.name : "Remove " + draft.name} onClick={() => remove(draft.key)} />
    </div>)}
  </div>;
}

export function ConversationAttachment({ actorId, reference }: {
  actorId: string; reference: Extract<ContentBlock, { type: "blob_ref" }>;
}) {
  const zh = useUiLocale().startsWith("zh");
  const port = useContext(CodingAttachments);
  const [snapshot, setSnapshot] = useState<{ src?: string; text?: string }>();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const name = reference.name || (zh ? "附件" : "Attachment");
  return <div className={styles.saved}>
    <Button disabled={!port || pending} onClick={async () => {
      if (!port || pending) return;
      if (snapshot) { setSnapshot(undefined); return; }
      setPending(true); setFailed(false);
      try {
        const result = await port.get(actorId, reference.uri.slice(localUri.length));
        if (result.mimeType !== reference.mimeType) throw new Error("Unsupported attachment");
        if (result.mimeType === "image/png" || result.mimeType === "image/jpeg") {
          setSnapshot({ src: "data:" + result.mimeType + ";base64," + result.base64 });
        } else if (result.mimeType === "text/plain") {
          setSnapshot({ text: new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(result.base64), c => c.charCodeAt(0))) });
        }
      } catch { setFailed(true); }
      finally { setPending(false); }
    }} aria-expanded={Boolean(snapshot)}><Icon name="attach" size="sm" /> {name}</Button>
    {snapshot?.src && <img src={snapshot.src} alt={name} draggable={false} />}
    {snapshot?.text !== undefined && <pre>{snapshot.text}</pre>}
    {failed && <p role="alert">{zh ? "附件已不可用。" : "Attachment unavailable."}</p>}
  </div>;
}
