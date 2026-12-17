import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { McpManager, type McpRuntimeServerSpec } from "@duya/mcp";
import { describe, expect, it } from "vitest";
import { openIsolatedCodegraph, scopedCodegraphRoot } from "./isolated-codegraph.js";

async function makeRoots() {
  const parent = await mkdtemp(join(tmpdir(), "duya-codegraph-test-"));
  const project = join(parent, "project");
  const dataDir = join(parent, "duya-data");
  await mkdir(project);
  await mkdir(dataDir);
  return { parent, project, dataDir };
}

function spec(root: string, overrides: Partial<McpRuntimeServerSpec["transport"]> = {}): McpRuntimeServerSpec {
  return {
    id: "fixture-codegraph",
    displayName: "Fixture Codegraph",
    origin: { kind: "user" },
    enabled: true,
    transport: {
      type: "stdio",
      command: "codegraph",
      args: ["serve", "--mcp"],
      workspaceIsolation: { root },
      ...overrides,
    } as McpRuntimeServerSpec["transport"],
  };
}

describe("workspace-isolated Codegraph admission", () => {
  it("admits only the explicitly opted-in, supported user Codegraph command", async () => {
    const roots = await makeRoots();
    try {
      await expect(scopedCodegraphRoot(roots.dataDir, spec(roots.project))).resolves.toBe(roots.project);
    } finally {
      await rm(roots.parent, { recursive: true, force: true });
    }
  });

  it.each([
    ["other command", { command: "python" }],
    ["extra argument", { args: ["serve", "--mcp", "--dangerous"] }],
    ["custom working directory", { cwd: "/tmp" }],
    ["custom environment", { env: { NODE_OPTIONS: "--require=/tmp/injected.js" } }],
    ["missing explicit workspace isolation", { workspaceIsolation: undefined }],
  ] as const)("rejects %s without falling back to an unrestricted adapter", async (_label, overrides) => {
    const roots = await makeRoots();
    try {
      await expect(scopedCodegraphRoot(roots.dataDir, spec(roots.project, overrides))).rejects.toThrow();
    } finally {
      await rm(roots.parent, { recursive: true, force: true });
    }
  });

  it("rejects non-user origins and workspace/data overlap", async () => {
    const roots = await makeRoots();
    try {
      await expect(scopedCodegraphRoot(roots.dataDir, {
        ...spec(roots.project), origin: { kind: "workspace", workspacePath: roots.project },
      })).rejects.toThrow();
      await expect(scopedCodegraphRoot(roots.dataDir, spec(roots.dataDir))).rejects.toThrow();
      await expect(scopedCodegraphRoot(roots.dataDir, spec(roots.parent))).rejects.toThrow();
    } finally {
      await rm(roots.parent, { recursive: true, force: true });
    }
  });
});

const canRunLinuxIntegration = process.platform === "linux" &&
  process.env.DUYA_TEST_CODEGRAPH_BWRAP === "1" &&
  spawnSync("/usr/bin/bwrap", ["--version"], { encoding: "utf8" }).status === 0 &&
  spawnSync("codegraph", ["--version"], { encoding: "utf8" }).status === 0;

describe.runIf(canRunLinuxIntegration)("isolated Codegraph MCP integration", () => {
  it("indexes a harmless fixture and returns its source over a real MCP tool call", async () => {
    const roots = await makeRoots();
    const source = "def rainfall_total(observations):\n    return sum(observations)\n";
    await writeFile(join(roots.project, "demo.py"), source, "utf8");
    const manager = new McpManager({
      allowStdio: false,
      isolatedStdio: (serverSpec, signal) => openIsolatedCodegraph(roots.dataDir, serverSpec, signal),
    });
    try {
      await manager.upsertServer(spec(roots.project));
      const deadline = Date.now() + 90_000;
      while (manager.getSnapshot("fixture-codegraph")?.state !== "ready" && Date.now() < deadline) {
        const snapshot = manager.getSnapshot("fixture-codegraph");
        if (snapshot?.state === "failed") throw new Error(snapshot.lastError ?? "Codegraph MCP failed to start");
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      expect(manager.getSnapshot("fixture-codegraph")?.state).toBe("ready");
      const tool = manager.getCatalog("fixture-codegraph")?.tools[0];
      expect(tool?.name).toBe("codegraph_explore");
      const schema = tool?.inputSchema as { type?: string; properties?: Record<string, unknown>; required?: string[] };
      expect(schema.type).toBe("object");
      expect(schema.properties).toHaveProperty("query");
      expect(schema.required).toContain("query");

      const args: Record<string, unknown> = { query: "rainfall_total" };
      if (schema.properties?.projectPath) args.projectPath = roots.project;
      const result = await manager.callTool("fixture-codegraph", tool!.name, args);
      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result.content)).toContain("rainfall_total");
      expect(JSON.stringify(result.content)).toContain("return sum(observations)");
    } finally {
      await manager.close();
      await rm(roots.parent, { recursive: true, force: true });
    }
  }, 120_000);
});
