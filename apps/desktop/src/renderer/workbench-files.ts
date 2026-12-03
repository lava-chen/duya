import type { UiFilesPort } from "@duya/ui/extensions";

interface DesktopFilesBridge {
  browse(path: string, root: string, depth?: number): Promise<{ success: boolean; error?: string; tree: ReadonlyArray<{ name: string; path: string; type: "file" | "directory" }> }>;
  preview(path: string, root: string): Promise<{ success: boolean; error?: string; kind?: string; content?: string; truncated?: boolean }>;
}

function join(root: string, relative: string): string {
  const parts = relative.split(/[\\/]/);
  if (relative.startsWith("/") || relative.startsWith("\\") || parts.some((part) => part === ".." || part === ".") || /^[a-z]:/i.test(relative)) {
    throw new Error("Invalid workspace path");
  }
  return relative ? `${root.replace(/[\\/]+$/, "")}/${parts.join("/")}` : root;
}

export function createDesktopWorkbenchFiles(bridge: DesktopFilesBridge): UiFilesPort {
  return {
    async list(root, directory) {
      const result = await bridge.browse(join(root, directory), root, 1);
      if (!result.success) throw new Error(result.error ?? "Unable to list files");
      return result.tree.map((entry) => ({
        name: entry.name,
        path: directory ? `${directory}/${entry.path.replaceAll("\\", "/")}` : entry.path.replaceAll("\\", "/"),
        kind: entry.type,
      }));
    },
    async read(root, relative) {
      const result = await bridge.preview(join(root, relative), root);
      if (!result.success) throw new Error(result.error ?? "Unable to read file");
      if (result.kind !== "text" || result.content === undefined) throw new Error("File is not text");
      return result.content + (result.truncated ? "\n…" : "");
    },
  };
}
