import { expect, it } from "vitest";
import { workspaceFilePath } from "./workspace-file-path";

it("converts only workspace-relative paths, local absolute descendants and the workspace mount", () => {
  expect(workspaceFilePath("/home/dev/repo/src/a.ts", "/home/dev/repo")).toBe("src/a.ts");
  expect(workspaceFilePath("/workspace/src/a.ts", "/home/dev/repo")).toBe("src/a.ts");
  expect(workspaceFilePath("./src/a.ts", "/home/dev/repo")).toBe("src/a.ts");
  expect(workspaceFilePath("C:\\dev\\repo\\src\\a.ts", "C:\\dev\\repo")).toBe("src/a.ts");
  expect(workspaceFilePath("/home/dev/repo-other/a.ts", "/home/dev/repo")).toBeUndefined();
  expect(workspaceFilePath("/workspace/../secret", "/home/dev/repo")).toBeUndefined();
  expect(workspaceFilePath("src/../secret", "/home/dev/repo")).toBeUndefined();
});
