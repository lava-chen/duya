import { describe, expect, it, vi } from "vitest";
import { createDesktopWorkbenchFiles } from "../../../renderer/workbench-files";

describe("desktop workbench files", () => {
  it("anchors browse and preview to the workspace", async () => {
    const bridge = {
      browse: vi.fn(async () => ({ success: true, tree: [{ name: "a.ts", path: "a.ts", type: "file" as const }] })),
      preview: vi.fn(async () => ({ success: true, kind: "text", content: "hello" })),
    };
    const files = createDesktopWorkbenchFiles(bridge);
    expect(await files.list("/repo", "src")).toEqual([{ name: "a.ts", path: "src/a.ts", kind: "file" }]);
    expect(bridge.browse).toHaveBeenCalledWith("/repo/src", "/repo", 1);
    expect(await files.read("/repo", "src/a.ts")).toBe("hello");
    expect(bridge.preview).toHaveBeenCalledWith("/repo/src/a.ts", "/repo");
    await expect(files.read("/repo", "../secret")).rejects.toThrow();
  });
});
