import { describe, expect, it, vi } from "vitest";
import { mergeMcp, mountedMcp } from "./configuration";
import { skillMetadata, workspaceSkillInventory } from "./workspace-skills";

describe("Plugin Hub MCP inventory", () => {
  it("groups exact MCP mounts and counts unique tool descriptors per server", () => {
    const paths = [
      "/ext/mcp/docs/tools/search", "/ext/mcp/docs/tools/search", "/ext/mcp/docs/tools/list",
      "/ext/mcp/docs/resources", "/ext/mcp/calendar/prompts", "/ext/mcp/calendar/tools/",
      "/ext/mcpish/foo/tools/search", "/ext/other/tools/search", "/ext/mcp//tools/search", "/ext/mcp/incomplete",
    ];
    expect(mountedMcp(paths.map(resource => ({ resource })))).toEqual([
      { id: "docs", tools: 2, toolNames: ["list", "search"] }, { id: "calendar", tools: 0, toolNames: [] },
    ]);
  });
});

it("keeps distinct workspace bindings without a phantom unmounted config or binding suffixes", () => {
  const ids = ["a", "b"].map(key => "codegraph-" + key.repeat(40));
  const mounts = mountedMcp(ids.map(id => ({ resource: "/ext/mcp/" + id + "/tools/codegraph_explore/" + "a".repeat(64) })));
  const rows = mergeMcp(mounts, [{ id: "codegraph", enabled: true }]);
  expect(rows.map(row => row.id)).toEqual(ids);
  expect(rows.every(row => row.mounted && row.toolNames.join() === "codegraph_explore")).toBe(true);
});

it("keeps configured servers distinct from mounted servers", () => {
  expect(mergeMcp([{ id: "on", tools: 1, toolNames: ["find"] }], [{ id: "off", enabled: false }, { id: "on", enabled: true }])).toEqual([
    { id: "off", enabled: false, mounted: false, toolNames: [] },
    { id: "on", enabled: true, mounted: true, toolNames: ["find"] },
  ]);
});

it("reads only workspace skill entries and never returns the full body", async () => {
  const readWorkspaceFile = vi.fn(async () => "---\r\nname: test skill\r\ndescription: Read me\r\n---\r\nprivate instruction body");
  const inventory = workspaceSkillInventory({
    listSessions: vi.fn(async () => []),
    listWorkspaceFiles: vi.fn(async (_actor: string, path: string) => ({
      entries: path === ".duya/skills" ? [
        { name: "sample", kind: "dir" as const }, { name: "../outside", kind: "dir" as const },
        { name: "link", kind: "other" as const },
      ] : [],
      next_cursor: null,
    })),
    readWorkspaceFile,
  });
  expect(await inventory.list("actor")).toEqual([{ id: ".duya/skills/sample/SKILL.md", name: "test skill", description: "Read me" }]);
  expect(readWorkspaceFile).toHaveBeenCalledExactlyOnceWith("actor", ".duya/skills/sample/SKILL.md");
  expect(skillMetadata("# Title\nA short summary", "fallback")).toEqual({ name: "fallback", description: "A short summary" });
});


it("deduplicates skill display names across both roots, preferring .duya metadata", async () => {
  const readWorkspaceFile = vi.fn(async (_actor: string, path: string) => {
    const description = path.startsWith(".duya/") ? "Local skill" : "Portable skill";
    return `---\nname: shared skill\ndescription: ${description}\n---\nprivate body`;
  });
  const listWorkspaceFiles = vi.fn(async (_actor: string, path: string) => ({
    entries: [{ name: path === ".duya/skills" ? "local" : "portable", kind: "dir" as const }],
    next_cursor: null,
  }));
  const inventory = workspaceSkillInventory({
    listSessions: vi.fn(async () => []),
    listWorkspaceFiles,
    readWorkspaceFile,
  });
  expect(await inventory.list("actor")).toEqual([{
    id: ".duya/skills/local/SKILL.md",
    name: "shared skill",
    description: "Local skill",
  }]);
  expect(listWorkspaceFiles.mock.calls.map(call => call[1])).toEqual([".duya/skills", ".agents/skills"]);
  expect(readWorkspaceFile.mock.calls).toEqual([
    ["actor", ".duya/skills/local/SKILL.md"],
    ["actor", ".agents/skills/portable/SKILL.md"],
  ]);
});
