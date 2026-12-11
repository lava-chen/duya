import type { SessionPort } from "@duya/plugin/session";
import type { HostContext } from "@duya/ui";
import type { NotebookSessionProjection } from "../presentation.js";

export interface VaultFile { name: string; kind: "dir" | "file"; path: string }
export type FolderVault = { path: string; actorId: string };
export type VaultClient = SessionPort<NotebookSessionProjection>;

export async function findFolderVault(client: VaultClient, path: string): Promise<FolderVault | undefined> {
  const existing = (await client.listSessionSummaries()).find(session =>
    session.protocol === "duya.notebook/v1" && session.title === "Notebook folder vault (files v1)" &&
    session.workspace === path && !["STOPPING", "FAILED", "TERMINATED"].includes(session.status));
  if (existing) return { path, actorId: existing.actorId };
}

export async function bindFolderVault(host: HostContext, client: VaultClient, path: string): Promise<FolderVault> {
  const existing = await findFolderVault(client, path);
  if (existing) return existing;
  const actor = await client.createSession({
    harnessSpec: { type: "template", name: "duya-notebook" },
    protocol: "duya.notebook/v1", metadata: { title: "Notebook folder vault (files v1)" },
    mounts: [{ virtual_path: "/workspace", host_path: path, mode: "read_write" }],
    environment: host.sessions.workspaceBinding(path),
    grants: [{ resource_pattern: "/fs", actions: ["write"], policy: "allow", constraints: {
      path_prefixes: ["/workspace", path], allowed_hosts: null, allowed_methods: null, allowed_programs: null,
      allowed_harnesses: null, max_timeout_ms: null, max_bytes: null, allowed_secrets: null, extra: null,
    }, expires_at_ms: null }],
  });
  return { path, actorId: actor.actor_id };
}

export async function listVaultFolder(client: VaultClient, vault: FolderVault, parent: string): Promise<VaultFile[]> {
  const entries: VaultFile[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listWorkspaceFiles(vault.actorId, parent, cursor);
    for (const entry of page.entries) {
      if (!entry.name || entry.name.startsWith(".") || /[\/\\\0]/.test(entry.name)) continue;
      if (entry.kind !== "dir" && !(entry.kind === "file" && /\.md$/i.test(entry.name))) continue;
      entries.push({ name: entry.name, kind: entry.kind, path: parent ? `${parent}/${entry.name}` : entry.name });
    }
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  return entries.sort((a, b) => a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1);
}

/** Pick a display-friendly name; the guarded create still enforces no overwrite. */
export function untitledNoteFilename(title: string, names: Iterable<string>): string {
  const used = new Set(Array.from(names, name => name.normalize("NFC").toLowerCase()));
  for (let suffix = 0; ; suffix++) {
    const name = suffix ? `${title} ${suffix}.md` : `${title}.md`;
    if (!used.has(name.normalize("NFC").toLowerCase())) return name;
  }
}

/** CodeMirror edits LF text; the original bytes remain the disk-write validator. */
export function editorText(onDisk: string): string {
  return onDisk.replace(/\r\n?/g, "\n");
}

export function vaultText(draft: string, onDisk: string): string {
  const newline = onDisk.match(/\r\n|\r|\n/)?.[0];
  return newline && newline !== "\n" ? draft.replace(/\n/g, newline) : draft;
}

export async function saveVaultNote(client: VaultClient, vault: FolderVault, path: string, content: string, base: string | null): Promise<void> {
  const hash = base === null ? null : await crypto.subtle.digest("SHA-256", new TextEncoder().encode(base));
  const etag = hash && "sha256:" + Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, "0")).join("");
  const id = crypto.randomUUID();
  const handle = await client.openSession(vault.actorId);
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error("Save was not confirmed. Refresh the file before retrying.")), 8000);
      const unsubscribe = handle.store.subscribe(() => {
        const result = handle.store.getSnapshot().vaultSaves.find(item => item.id === id);
        if (result) finish(result.ok ? undefined : new Error(result.reason ?? "File already exists, changed on disk, or cannot be written."));
      });
      function finish(error?: Error) {
        clearTimeout(timer);
        unsubscribe();
        if (error) reject(error); else resolve();
      }
      void handle.send({ type: "doc.save", doc_id: path, rev: 0, content, guard: { id, etag } }, id)
        .catch(error => finish(error instanceof Error ? error : new Error(String(error))));
    });
  } finally {
    await handle.close().catch(() => {});
  }
}
