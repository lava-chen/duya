const key = "duya.coding.last-workspace.v1";
type LastWorkspace = { path: string; presetId?: string };

function isWorkspacePath(path: unknown): path is string {
  return typeof path === "string" && path.length <= 4096 && !path.includes("\0") &&
    (/^\/(?!\/)/u.test(path) || /^[a-z]:[\\/]/iu.test(path));
}

export function readLastWorkspace(): LastWorkspace | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "null") as LastWorkspace | null;
    if (value && isWorkspacePath(value.path) && (value.presetId === undefined ||
      (typeof value.presetId === "string" && value.presetId.length > 0 && value.presetId.length <= 128))) return value;
  } catch { /* Storage may be unavailable in private windows. */ }
}

export function rememberWorkspace(path: string, presetId?: string): void {
  try {
    if (isWorkspacePath(path)) localStorage.setItem(key, JSON.stringify({ path, presetId }));
    else localStorage.removeItem(key);
  } catch { /* The active selection still works without local storage. */ }
}
