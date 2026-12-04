import { TreeView } from "@duya/ui/workspace";
import { CodeBlock } from "@duya/ui/agent";
import React, { useEffect, useState } from "react";
import type { UiExtension } from "../../extensions/types";
import { useUiLocale } from "../../workbench/runtime/locale";
import { fileMessages } from "./messages";
import styles from "./files.module.css";

export interface UiFileEntry {
  readonly path: string;
  readonly name: string;
  readonly kind: "file" | "directory";
}

/** Paths are relative to the workspace; the host must enforce its boundary. */
export interface UiFilesPort {
  list(workspace: string, path: string, actorId: string): Promise<ReadonlyArray<UiFileEntry>>;
  read(workspace: string, path: string, actorId: string): Promise<string>;
}

function FileList({ port, workspace, actorId, open }: { port?: UiFilesPort; workspace: string | null; actorId: string; open: (path: string) => void }) {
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
    void port.list(workspace, path, actorId).then(
      (items) => { if (active) { setEntries(items); setLoading(false); } },
      () => { if (active) { setError("load"); setLoading(false); } },
    );
    return () => { active = false; };
  }, [port, workspace, path, revision, actorId]);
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
    <TreeView label={labels.title} items={entries.map(entry => ({ id: entry.path, label: entry.name + (entry.kind === "directory" ? "/" : "") }))}
      onSelect={id => {
        const entry = entries.find(item => item.path === id);
        if (!entry) return;
        if (entry.kind === "directory") setSegments([...segments, { name: entry.name, path: entry.path }]);
        else open(entry.path);
      }} />
  </div>;
}

function FilePreview({ port, workspace, path, actorId }: { port?: UiFilesPort; workspace: string; path: string; actorId: string }) {
  const labels = fileMessages(useUiLocale());
  const [content, setContent] = useState<string | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    setContent(null); setError("");
    if (!port || !path || !workspace) return;
    let active = true;
    void port.read(workspace, path, actorId).then((text) => { if (active) setContent(text); }, () => { if (active) setError("read"); });
    return () => { active = false; };
  }, [port, workspace, path, actorId]);
  if (!port) return <p className="text-[var(--muted)]">{labels.unavailable}</p>;
  if (!workspace || !path) return <p className="text-[var(--muted)]">{labels.select}</p>;
  if (error) return <p role="alert">{labels.readError}</p>;
  return <CodeBlock className={styles.preview}>{content ?? labels.loading}</CodeBlock>;
}

export function createFilesUiExtension(port?: UiFilesPort): UiExtension {
  return {
    name: "builtin.ui.files",
    register(api) {
      api.registerSidebarSection?.({ id: "builtin.files", title: "Files", localizeTitle: (locale) => fileMessages(locale).title, order: 20, render: (ctx) => {
        const workspace = ctx.sessions.find((session) => session.actorId === ctx.activeActorId)?.workspace ?? null;
        const actorId = ctx.activeActorId ?? "";
        return <FileList key={actorId + ":" + (workspace ?? "")} port={port} workspace={workspace} actorId={actorId}
          open={path => ctx.openPanel("builtin.file-preview", actorId + ":" + path, { path, workspace, actorId })} />;
      } });
      api.registerPanelPage?.({ id: "builtin.file-preview", title: "File preview", localizeTitle: (locale) => fileMessages(locale).preview, multiInstance: true, render: (tab) => <FilePreview port={port} actorId={typeof tab.params?.actorId === "string" ? tab.params.actorId : ""} workspace={typeof tab.params?.workspace === "string" ? tab.params.workspace : ""} path={typeof tab.params?.path === "string" ? tab.params.path : ""} /> });
      api.registerCommand?.({ id: "files", description: "Open file preview", localizeDescription: (locale) => fileMessages(locale).command, run: (ctx) => { ctx.openPanel("builtin.file-preview"); } });
    },
  };
}
