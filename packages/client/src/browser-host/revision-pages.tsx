import React, { useCallback, useEffect, useRef, useState } from "react";

type Read = (segments: readonly string[]) => Promise<File>;
type Page = { readonly resource: string; readonly sha256: string; readonly bytes: number; readonly width: number; readonly height: number };
type Published = { readonly revision: string; readonly pages: readonly Page[] };
const hex = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const validInt = (n: unknown, max: number): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0 && n <= max;
const pageLimit = 8 * 1024 * 1024;
const pngHeader = [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82];
const pngEnd = [0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130];
const fail = () => { throw new Error("Invalid or incomplete preview revision."); };
type JsonObject = Record<string, unknown>;

async function hash(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), n => n.toString(16).padStart(2, "0")).join("");
}

async function bounded(file: File, limit: number) {
  if (!validInt(file.size, limit)) return fail();
  return file.arrayBuffer();
}

function record(bytes: ArrayBuffer): JsonObject {
  const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  return data && typeof data === "object" && !Array.isArray(data) ? data as JsonObject : fail();
}

export async function readPublishedPages(read: Read, previous?: Published): Promise<Published> {
  const pointer = record(await bounded(await read(["current.json"]), 2048));
  if (!hex(pointer.revision) || !hex(pointer.sourceSha256)) return fail();
  if (previous?.revision === pointer.revision) return previous;
  const bytes = await bounded(await read(["revisions", pointer.revision, "index.json"]), 128 * 1024);
  if (await hash(bytes) !== pointer.revision) return fail();
  const data = record(bytes);
  if (data.schemaVersion !== 1 || data.sourceSha256 !== pointer.sourceSha256 ||
      !Array.isArray(data.pages) || !validInt(data.pages.length, 128)) return fail();
  let total = 0;
  const pages = data.pages.map((item: unknown, index: number) => {
    if (!item || typeof item !== "object") return fail();
    const p = item as JsonObject;
    if (p.page !== index + 1 || !hex(p.sha256) || p.resource !== `${p.sha256}.png` ||
        !validInt(p.bytes, pageLimit) || !validInt(p.width, 16000000) || !validInt(p.height, 16000000) ||
        p.width * p.height > 16000000) return fail();
    total += p.bytes;
    return { resource: p.resource, sha256: p.sha256, bytes: p.bytes, width: p.width, height: p.height };
  });
  if (total > 128 * 1024 * 1024) return fail();
  return { revision: pointer.revision, pages };
}

export async function readPublishedPage(read: Read, revision: string, page: Page) {
  const file = await read(["revisions", revision, page.resource]);
  if (file.size !== page.bytes) return fail();
  const bytes = await bounded(file, pageLimit);
  const view = new Uint8Array(bytes);
  const header = new DataView(bytes);
  if (bytes.byteLength < 45 || !pngHeader.every((n, i) => view[i] === n) ||
      !pngEnd.every((n, i) => view[view.length - pngEnd.length + i] === n) ||
      header.getUint32(16) !== page.width || header.getUint32(20) !== page.height ||
      await hash(bytes) !== page.sha256) return fail();
  return new Blob([bytes], { type: "image/png" });
}

/** Electron and browsers without directory handles can import a snapshot via the file input. */
export function selectedDirectory(files: Iterable<File>): Read {
  const index = new Map<string, File>();
  let root: string | undefined;
  for (const file of files) {
    const [dir, ...parts] = file.webkitRelativePath.split("/");
    if (!dir || (root && dir !== root) || index.size >= 2048) return fail();
    root = dir;
    const key = parts.join("/");
    if (index.has(key)) return fail();
    index.set(key, file);
  }
  return async parts => index.get(parts.join("/")) ?? fail();
}

type Directory = {
  getDirectoryHandle(name: string): Promise<Directory>;
  getFileHandle(name: string): Promise<{ getFile(): Promise<File> }>;
};
type DirectoryPicker = (options: { readonly mode: "read" }) => Promise<Directory>;

function fromHandle(root: Directory): Read {
  return async segments => {
    let current = root;
    for (const dir of segments.slice(0, -1)) current = await current.getDirectoryHandle(dir);
    return (await current.getFileHandle(segments.at(-1)!)).getFile();
  };
}

export function RevisionPages({ title }: { readonly title: string }) {
  const [source, setSource] = useState<{ read: Read; watch: boolean }>();
  const [publication, setPublication] = useState<Published>();
  const [selected, setSelected] = useState(0);
  const [image, setImage] = useState<{ key: string; url: string }>();
  const [warning, setWarning] = useState("");
  const [pageError, setPageError] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const picker = useRef<HTMLInputElement>(null);
  const selection = useRef(0);
  useEffect(() => () => { selection.current++; }, []);
  const attach = useCallback((read: Read, watch: boolean) => {
    setWarning(""); setPublication(undefined); setSelected(0); setSource({ read, watch });
  }, []);
  const open = async () => {
    const generation = ++selection.current;
    const handlePicker = (window as Window & { showDirectoryPicker?: DirectoryPicker }).showDirectoryPicker;
    if (!handlePicker) { picker.current?.click(); return; }
    try {
      const directory = await handlePicker.call(window, { mode: "read" });
      if (generation === selection.current) attach(fromHandle(directory), true);
    } catch (error) {
      if (generation !== selection.current || (error as Error)?.name === "AbortError") return;
      setWarning("This host could not open the folder live. Select a snapshot instead.");
    }
  };
  useEffect(() => {
    if (!source) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    let previous: Published | undefined;
    async function sync() {
      try {
        const next = await readPublishedPages(source!.read, previous);
        if (live) {
          if (next !== previous) {
            previous = next;
            setPublication(next);
          }
          setWarning("");
        }
      } catch {
        if (live) setWarning("Preview folder is missing, unreadable, or still being published.");
      } finally {
        if (live && source!.watch) timer = setTimeout(sync, 2000);
      }
    }
    void sync();
    return () => { live = false; clearTimeout(timer); };
  }, [source, refresh]);
  const index = publication ? Math.min(selected, publication.pages.length - 1) : 0;
  const key = publication ? `${publication.revision}:${index}` : "";
  useEffect(() => {
    if (!publication || !source) return;
    let live = true;
    let url: string | undefined;
    setPageError(false);
    setImage(undefined);
    void readPublishedPage(source.read, publication.revision, publication.pages[index]!).then(blob => {
      if (!live) return;
      url = URL.createObjectURL(blob);
      setImage({ key, url });
    }, () => { if (live) setPageError(true); });
    return () => { live = false; if (url) URL.revokeObjectURL(url); };
  }, [publication, source, index, key]);
  const onInput = (event: React.ChangeEvent<HTMLInputElement>) => {
    if (event.target.files?.length) {
      selection.current++;
      try { attach(selectedDirectory(event.target.files), false); }
      catch { setWarning("Choose one preview output folder."); }
    }
    event.target.value = "";
  };
  return <section aria-label={title} style={{ display: "grid", gap: 8, padding: 12, maxHeight: "100%", overflow: "auto" }}>
    <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
      <button type="button" onClick={() => { void open(); }}>Open preview folder</button>
      <button type="button" onClick={() => picker.current?.click()}>Import snapshot</button>
      {source?.watch && <button type="button" onClick={() => setRefresh(n => n + 1)}>Check for updates</button>}
    </div>
    <input ref={picker} type="file" aria-label="Choose preview files" hidden {...{ webkitdirectory: "" }} onChange={onInput} />
    {warning && <p role="status">{warning}{publication ? " Showing the last readable revision." : ""}</p>}
    {!source && <p>Choose the output folder created by the presentation preview helper.</p>}
    {publication && <>
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <button type="button" disabled={index === 0} onClick={() => setSelected(index - 1)}>Previous page</button>
        <span aria-live="polite">{index + 1} / {publication.pages.length}</span>
        <button type="button" disabled={index === publication.pages.length - 1} onClick={() => setSelected(index + 1)}>Next page</button>
      </div>
      {pageError ? <p role="alert">Page could not be verified or decoded.</p> :
        image?.key === key && <img src={image.url} alt={`Page ${index + 1}`} onError={() => setPageError(true)}
          style={{ width: "100%", height: "auto", objectFit: "contain" }} />}
    </>}
  </section>;
}
