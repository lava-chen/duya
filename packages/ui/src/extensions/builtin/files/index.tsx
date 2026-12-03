import React, { useEffect, useState } from "react";
import type { UiExtension } from "../../types";
import { useUiLocale } from "../../../runtime/locale";
import { fileMessages } from "./messages";
import styles from "./files.module.css";

export interface UiFileEntry {
  readonly path: string;
  readonly name: string;
  readonly kind: "file" | "directory";
}

/** Paths are relative to the workspace; the host must enforce its boundary. */
export interface UiFilesPort {
  list(workspace: string, path: string): Promise<ReadonlyArray<UiFileEntry>>;
  read(workspace: string, path: string): Promise<string>;
}

function FileList({ port, workspace, open }: { port?: UiFilesPort; workspace: string | null; open: (path: string) => void }) {
  const labels = fileMessages(useUiLocale());
  const [segments, setSegments] = useState<ReadonlyArray<{ name: string; path: string }>>([]);
  const [entries, setEntries] = useState<ReadonlyArray<UiFileEntry>>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [revision, setRevision] = useState(0);
  const path = segments.at(-1)?.path ?? "";
  useEffect(() => { setSegments([]); }, [workspace]);
  useEffect(() => {
    if (!port || !workspace) return;
    let active = true;
    setError(""); setEntries([]); setLoading(true);
    void port.list(workspace, path).then(
      (items) => { if (active) { setEntries(items); setLoading(false); } },
      () => { if (active) { setError("load"); setLoading(false); } },
    );
    return () => { active = false; };
  }, [port, workspace, path, revision]);
  if (!port) return <p className="text-xs text-[var(--muted)]">{labels.unavailable}</p>;
  if (!workspace) return <p className="text-xs text-[var(--muted)]">{labels.noWorkspace}</p>;
  return <div className={styles.list}>
    <nav aria-label={labels.location} className="flex flex-wrap gap-1">
      <button type="button" onClick={() => setSegments([])}>{labels.workspace}</button>
      {segments.map((segment, index) => <button key={segment.path} type="button" onClick={() => setSegments(segments.slice(0, index + 1))}>/ {segment.name}</button>)}
      <button type="button" aria-label={labels.refresh} onClick={() => setRevision((value) => value + 1)}>↻</button>
    </nav>
    {loading && <p role="status">{labels.loading}</p>}
    {error && <p role="alert">{labels.loadError}</p>}
    {!loading && !error && entries.length === 0 && <p className="text-[var(--muted)]">{labels.empty}</p>}
    {entries.map((entry) => <button className={styles.entry} type="button" key={entry.path} onClick={() => entry.kind === "directory" ? setSegments([...segments, { name: entry.name, path: entry.path }]) : open(entry.path)}>{entry.name}{entry.kind === "directory" ? "/" : ""}</button>)}
  </div>;
}

function FilePreview({ port, workspace, path }: { port?: UiFilesPort; workspace: string; path: string }) {
  const labels = fileMessages(useUiLocale());
  const [content, setContent] = useState<string | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    setContent(null); setError("");
    if (!port || !path || !workspace) return;
    let active = true;
    void port.read(workspace, path).then((text) => { if (active) setContent(text); }, () => { if (active) setError("read"); });
    return () => { active = false; };
  }, [port, workspace, path]);
  if (!port) return <p className="text-[var(--muted)]">{labels.unavailable}</p>;
  if (!workspace || !path) return <p className="text-[var(--muted)]">{labels.select}</p>;
  if (error) return <p role="alert">{labels.readError}</p>;
  return <pre className={styles.preview}>{content ?? labels.loading}</pre>;
}

export function createFilesUiExtension(port?: UiFilesPort): UiExtension {
  return {
    name: "builtin.ui.files",
    register(api) {
      api.registerSidebarSection?.({ id: "builtin.files", title: "Files", localizeTitle: (locale) => fileMessages(locale).title, order: 20, render: (ctx) => {
        const workspace = ctx.sessions.find((session) => session.actorId === ctx.activeActorId)?.workspace ?? null;
        return <FileList key={workspace ?? ""} port={port} workspace={workspace} open={(path) => ctx.openPanel("builtin.file-preview", path, { path, workspace })} />;
      } });
      api.registerPanelPage?.({ id: "builtin.file-preview", title: "File preview", localizeTitle: (locale) => fileMessages(locale).preview, multiInstance: true, render: (tab) => <FilePreview port={port} workspace={typeof tab.params?.workspace === "string" ? tab.params.workspace : ""} path={typeof tab.params?.path === "string" ? tab.params.path : ""} /> });
      api.registerCommand?.({ id: "files", description: "Open file preview", localizeDescription: (locale) => fileMessages(locale).command, run: (ctx) => { ctx.openPanel("builtin.file-preview"); } });
    },
  };
}
