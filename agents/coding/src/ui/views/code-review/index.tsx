import { DiffView } from "@duya/ui/agent";
import React, { useEffect, useState } from "react";
import type { UiExtension } from "../../extensions/types";

export interface UiReviewFile {
  readonly path: string;
  readonly status: string;
  readonly additions: number;
  readonly removals: number;
}
export interface UiReviewPort {
  list(workspace: string): Promise<{ readonly isGitRepo: boolean; readonly files: ReadonlyArray<UiReviewFile> }>;
  diff(workspace: string, path: string): Promise<{ readonly patch: string; readonly truncated?: boolean; readonly binary?: boolean }>;
}

function ReviewPanel({ port, workspace }: { port?: UiReviewPort; workspace: string | null }) {
  const [files, setFiles] = useState<ReadonlyArray<UiReviewFile>>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [patch, setPatch] = useState<{ patch: string; truncated?: boolean; binary?: boolean } | null>(null);
  const [error, setError] = useState("");
  const [diffError, setDiffError] = useState("");
  const [loading, setLoading] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!port || !workspace) return;
    let active = true;
    setFiles([]); setSelected(null); setError(""); setLoading(true);
    void port.list(workspace).then((result) => {
      if (!active) return;
      setLoading(false);
      if (!result.isGitRepo) { setError("Not a Git repository"); return; }
      setFiles(result.files);
    }, () => { if (active) { setLoading(false); setError("Could not load changes"); } });
    return () => { active = false; };
  }, [port, workspace, revision]);
  useEffect(() => {
    setPatch(null); setDiffError("");
    if (!port || !workspace || !selected) return;
    let active = true;
    void port.diff(workspace, selected).then((result) => { if (active) setPatch(result); }, () => { if (active) setDiffError("Could not load diff"); });
    return () => { active = false; };
  }, [port, workspace, selected]);
  if (!port) return <p className="text-xs text-[var(--muted)]">Code review unavailable</p>;
  if (!workspace) return <p className="text-xs text-[var(--muted)]">No active workspace</p>;
  return <div className="space-y-2 text-xs text-[var(--text)]">
    <button type="button" onClick={() => setRevision((value) => value + 1)}>Refresh changes</button>
    {loading && <p role="status">Loading…</p>}
    {error && <p role="alert">{error}</p>}
    {!loading && !error && !files.length && <p className="text-[var(--muted)]">No changes</p>}
    <ul>{files.map((file) => <li key={file.path}><button type="button" className="block w-full text-left hover:text-[var(--accent)]" onClick={() => setSelected(file.path)} aria-pressed={selected === file.path}>{file.path} · {file.status} +{file.additions} −{file.removals}</button></li>)}</ul>
    {selected && <section><h3 className="font-medium">{selected}</h3>{diffError ? <p role="alert">{diffError}</p> : patch ? <>{patch.binary && <p>Binary file</p>}{patch.truncated && <p>Diff truncated</p>}<DiffView patch={patch.patch} label={`Diff for ${selected}`} /></> : <p role="status">Loading diff…</p>}</section>}
  </div>;
}

export function createCodeReviewUiExtension(port?: UiReviewPort): UiExtension {
  return { name: "builtin.ui.code-review", register(api) {
    api.registerPanelPage?.({ id: "builtin.code-review", title: "Code review", render: (_tab, ctx) => <ReviewPanel port={port} workspace={ctx.sessions.find((session) => session.actorId === ctx.activeActorId)?.workspace ?? null} /> });
    api.registerRailAction?.({ id: "builtin.rail.code-review", label: "Code review", onSelect: (ctx) => { ctx.openPanel("builtin.code-review"); } });
    api.registerCommand?.({ id: "code-review", description: "Open code review", run: (ctx) => { ctx.openPanel("builtin.code-review"); } });
  } };
}
