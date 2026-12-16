const keyFor = (projectId: string) => `duya.coordinator.overview.v1:${projectId}`;

// Map covers storage-disabled hosts for the lifetime of this renderer.
const current = new Map<string, boolean>();
export function overviewPreference(projectId: string): boolean | undefined {
  try {
    const value = localStorage.getItem(keyFor(projectId));
    return value === "open" ? true : value === "closed" ? false : undefined;
  } catch { return current.get(projectId); }
}
export function rememberOverview(projectId: string, open: boolean) {
  current.set(projectId, open);
  try { localStorage.setItem(keyFor(projectId), open ? "open" : "closed"); } catch { /* Still applies in this renderer. */ }
}
