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
