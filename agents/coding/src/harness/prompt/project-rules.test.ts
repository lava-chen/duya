import { describe, expect, it } from "vitest";
import { projectRulePathsForWorkspace } from "./project-rules.js";

describe("scoped project rules", () => {
  it("loads ancestors from workspace root to working directory, not sibling roots", () => {
    const paths = projectRulePathsForWorkspace("/work/monorepo/packages/app/", [
      "/work/other",
      "/work/monorepo/packages/app",
      "/work/monorepo/",
    ]);
    expect(paths.filter((file) => file.endsWith("/AGENTS.md") && !file.includes("/.duya/"))).toEqual([
      "/work/monorepo/AGENTS.md",
      "/work/monorepo/packages/AGENTS.md",
      "/work/monorepo/packages/app/AGENTS.md",
    ]);
    expect(paths.some((file) => file.startsWith("/work/other"))).toBe(false);
    expect(paths.at(-1)).toBe("/work/monorepo/packages/app/.duya/AGENTS.md");
  });

  it("does not traverse outside a mounted root or mistake a name prefix for a root", () => {
    const paths = projectRulePathsForWorkspace("/work/repo-extra", ["/work/repo"]);
    expect(paths.every((file) => file.startsWith("/work/repo-extra/"))).toBe(true);
    expect(projectRulePathsForWorkspace("relative", ["/work/repo"])).toEqual([]);
  });
});
