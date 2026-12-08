const recentVaultKey = "duya.notebook.recent-folder.v1";

export interface RecentVault {
  readonly folder: string;
  readonly note?: string;
  readonly autosave?: boolean;
}

/** Remember navigation only; never record Markdown content or grant access. */
export function readRecentVault(): RecentVault | undefined {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(recentVaultKey) ?? "null");
    if (!value || typeof value !== "object" || !("folder" in value) || typeof value.folder !== "string" ||
        !value.folder || value.folder.length > 4096 || /[\u0000-\u001f]/.test(value.folder)) return;
    const note = "note" in value && typeof value.note === "string" && value.note.length <= 4096 &&
      !/[\\\u0000-\u001f]/.test(value.note) && /\.md$/i.test(value.note) &&
      value.note.split("/").every(segment => segment.length && !segment.startsWith(".")) ? value.note : undefined;
    return { folder: value.folder, ...(note && { note }), ...("autosave" in value && value.autosave === true && { autosave: true }) };
  } catch { return undefined; }
}

export function writeRecentVault(value: RecentVault): void {
  try { localStorage.setItem(recentVaultKey, JSON.stringify(value)); } catch { /* Optional convenience. */ }
}
