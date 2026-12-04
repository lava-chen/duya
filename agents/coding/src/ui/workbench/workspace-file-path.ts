/** Convert tool paths into the same primary-workspace namespace as the file browser. */
export function workspaceFilePath(path: string, workspace: string): string | undefined {
  const root = workspace.replaceAll("\\", "/").replace(/\/+$/, "");
  let relative = path.replaceAll("\\", "/").replace(/^\.\//, "");
  if (root && relative.startsWith(root + "/")) relative = relative.slice(root.length + 1);
  else if (relative.startsWith("/workspace/")) relative = relative.slice("/workspace/".length);
  if (!relative || /^[a-z]:/i.test(relative) || relative.includes("\0")
    || relative.split("/").some(part => part === "" || part === "." || part === "..")) return undefined;
  return relative;
}

/** A Markdown target is never a native navigation request. */
export function markdownWorkspaceFile(href: string, workspace: string): { path: string; line?: number } | null | undefined {
  if (!href || href.startsWith("#") || href.startsWith("//") ||
      (/^[a-z][a-z0-9+.-]*:/i.test(href) && !/^file:/i.test(href) && !/^[a-z]:[\\/]/i.test(href) && !/^[^:/]+:\d+(?::\d+)?(?:#.*)?$/.test(href))) return undefined;
  const [pathname, fragment] = href.split("#", 2);
  if (pathname.includes("?")) return null;
  let raw = pathname;
  if (/^file:/i.test(raw)) {
    // Only local file URLs are eligible; do not normalize URL dot segments.
    const local = /^file:\/\/(?:localhost)?(\/.*)$/i.exec(raw);
    if (!local) return null;
    raw = local[1].replace(/^\/(?=[a-z]:\/)/i, "");
  }
  try { raw = decodeURIComponent(raw); } catch { return null; }
  const location = /:(\d+)(?::\d+)?$/.exec(raw);
  if (location) raw = raw.slice(0, -location[0].length);
  if (/[\u0000-\u001f\u007f]/.test(raw) || /^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^[a-z]:[\\/]/i.test(raw)) return null;
  const path = workspaceFilePath(raw, workspace);
  if (!path) return null;
  const anchor = fragment && /^L(\d+)(?:-L?\d+)?$/i.exec(fragment);
  const line = Number(anchor ? anchor[1] : location?.[1]);
  return { path, line: Number.isSafeInteger(line) && line > 0 ? line : undefined };
}
