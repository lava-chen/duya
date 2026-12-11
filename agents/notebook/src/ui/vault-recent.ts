const recentVaultKey = "duya.notebook.recent-folder.v1";
const vaultHistoryKey = "duya.notebook.folder-history.v1";
const historyLimit = 12;

export interface RecentVault {
  readonly folder: string;
  readonly note?: string;
  readonly autosave?: boolean;
}

function parseVault(value: unknown): RecentVault | undefined {
  if (!value || typeof value !== "object" || !("folder" in value) || typeof value.folder !== "string" ||
      !value.folder || value.folder.length > 4096 || /[\u0000-\u001f]/.test(value.folder)) return;
  const note = "note" in value && typeof value.note === "string" && value.note.length <= 4096 &&
    !/[\\\u0000-\u001f]/.test(value.note) && /\.md$/i.test(value.note) &&
    value.note.split("/").every(segment => segment.length && !segment.startsWith(".")) ? value.note : undefined;
  return { folder: value.folder, ...(note && { note }), ...("autosave" in value && value.autosave === true && { autosave: true }) };
}

function read(key: string): unknown {
  try { return JSON.parse(localStorage.getItem(key) ?? "null"); } catch { return null; }
}

export function readVaultHistory(): RecentVault[] {
  const items = read(vaultHistoryKey);
  const old = read(recentVaultKey);
  const values: RecentVault[] = [];
  for (const item of [...(Array.isArray(items) ? items.slice(0, historyLimit) : []), old]) {
    const parsed = parseVault(item);
    if (parsed && !values.some(entry => entry.folder === parsed.folder)) values.push(parsed);
  }
  return values.slice(0, historyLimit);
}

/** Remember navigation only; never record Markdown content or grant access. */
export function writeRecentVault(value: RecentVault): RecentVault[] {
  const history = [value, ...readVaultHistory().filter(entry => entry.folder !== value.folder)].slice(0, historyLimit);
  try {
    localStorage.setItem(vaultHistoryKey, JSON.stringify(history));
    localStorage.setItem(recentVaultKey, JSON.stringify(value));
  } catch { /* Optional convenience. */ }
  return history;
}
