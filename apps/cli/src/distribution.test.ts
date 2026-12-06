import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInitialProjection } from "@duya/agent-coding/presentation";
import { loadBundledAgentTuiExtension, resolveCliDistribution } from "./distribution.js";
import { timelineBlocks } from "./tui/rendering/styled-timeline.js";
import { activateTui } from "./tui/runtime/activation.js";
import { loadTuiPluginsFromDisk } from "./tui/runtime/plugin-loader.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  vi.unstubAllEnvs();
});

describe("CLI default Agent and TUI presentation", () => {
  it("uses the Coding Agent's two permission modes for new sessions", () => {
    const policies = (grants: ReturnType<typeof resolveCliDistribution>["grants"]) =>
      Object.fromEntries(grants.map(({ resource_pattern, policy }) => [resource_pattern, policy]));

    expect(policies(resolveCliDistribution().grants)).toEqual({
      "/models/*": "allow",
      "/actors": "allow",
      "/actors/*": "allow",
      "/fs": "allow",
      "/process": "ask",
      "/ext/mcp/*": "ask",
      "/actors": "allow",
      "/actors/*": "allow",
    });
    expect(policies(resolveCliDistribution("auto-approve").grants)).toEqual({
      "/models/*": "allow",
      "/actors": "allow",
      "/actors/*": "allow",
      "/fs": "allow",
      "/process": "allow",
      "/ext/mcp/*": "allow",
      "/actors": "allow",
      "/actors/*": "allow",
    });
    for (const mode of ["ask", "auto-approve"] as const) {
      const grants = resolveCliDistribution(mode).grants;
      expect(grants.find(rule => rule.resource_pattern === "/actors")).toMatchObject({
        actions: ["spawn"],
        constraints: { allowed_harnesses: ["duya-coding"] },
      });
      expect(grants.find(rule => rule.resource_pattern === "/actors/*")?.actions).toEqual(["wait"]);
    }
  });

  it("installs the Coding Agent and activates its terminal presentation with plugin discovery disabled", async () => {
    vi.stubEnv("DUYA_BUNDLED_PLUGINS_DIR", "");
    const root = makeTempDir("duya-dist-");
    const dataDir = path.join(root, "data");
    const cwd = path.join(root, "ws");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });

    const dist = resolveCliDistribution();
    expect(dist.defaultHarnessName).toBe("duya-coding");
    expect(dist.defaultProtocol).toBe("duya.coding/v1");
    expect(dist.defaultTraits).toContain("duya.conversation/v1");
    expect(dist.harnesses).toHaveLength(1);
    expect(dist.bundledPluginDirs).toEqual([]);

    const loaded = await loadTuiPluginsFromDisk({
      dataDir,
      cwd,
      bundledPluginDirs: dist.bundledPluginDirs,
    });
    expect(loaded.diagnostics).toEqual([]);
    expect(loaded.extensions).toEqual([]);
    const activated = activateTui({
      plan: loaded.plan,
      extraExtensions: [await loadBundledAgentTuiExtension()],
      capabilities: { images: null, hyperlinks: false },
    });
    expect(activated.shell?.id).toBe("builtin.session");
    expect(activated.registry.resolveTraits("duya.coding/v1", [])).toEqual(dist.defaultTraits);

    // Presentation follows the Agent protocol even without a disk plugin.
    const snap = createInitialProjection("actor_1", "duya.coding/v1", "ACTIVE", []);
    snap.entries = [
      {
        actor_id: "actor_1",
        entry_id: "e_1",
        entry_seq: 1,
        parent_id: null,
        kind: "conversation.assistant_turn",
        data: {
          kind: "conversation.assistant_turn",
          sourceCallId: "c1",
          modelProfile: "default",
          stopReason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "t1",
              name: "edit",
              input: { path: "/workspace/a.ts", oldText: "oldVal", newText: "newVal" },
            },
          ],
        },
        created_at_ms: 100,
      },
    ];
    const markdown = activated.registry.resolveMarkdownService();
    const text = timelineBlocks(snap, "dark", false, markdown, 0, {}, activated.registry, 100)
      .flatMap((b) => b.render(100))
      .map((line) => line.spans.map((s) => s.text).join(""))
      .join("\n");
    expect(text).toContain("> edit /workspace/a.ts");
    expect(text).toContain("- oldVal");
    expect(text).toContain("+ newVal");
  });

  it("discovers the installed Agent's TUI extension from its plug-in manifest", async () => {
    const dist = resolveCliDistribution();
    const loaded = await loadTuiPluginsFromDisk({ bundledPluginDirs: dist.bundledPluginDirs });
    expect(loaded.plan.uiExtensions?.map(entry => entry.pluginId)).toContain("builtin:duya-coding");
    expect(loaded.extensions.map(extension => extension.name)).toContain("duya.agent-coding.tui");
  });

  it("keeps plugin toggles and former harness bindings away from the default Agent", async () => {
    const root = makeTempDir("duya-dist-plugins-");
    const dataDir = path.join(root, "data");
    const cwd = path.join(root, "ws");
    const plugin = path.join(dataDir, "plugins", "legacy");
    mkdirSync(plugin, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeFileSync(
      path.join(dataDir, "plugins.json"),
      JSON.stringify({
        disabled: ["duya.agent-coding"],
        trusted: ["example.legacy"],
        bindings: { harness: "replacement" },
      }),
    );
    writeFileSync(path.join(plugin, "duya-plugin.json"), JSON.stringify({
      schemaVersion: 1,
      id: "example.legacy",
      version: "0.1.0",
      contributes: {
        harness: { entry: "./agent.mjs", harnessIds: ["replacement"] },
        tui: { entry: "./tui.mjs" },
      },
    }));
    writeFileSync(path.join(plugin, "agent.mjs"), "export {};\n");
    writeFileSync(path.join(plugin, "tui.mjs"), 'export default { name: "legacy-tui", register() {} };\n');

    const dist = resolveCliDistribution();
    expect(dist.harnesses.map((harness) => harness.name)).toEqual(["duya-coding"]);
    expect(dist.defaultHarnessName).toBe("duya-coding");

    const loaded = await loadTuiPluginsFromDisk({
      dataDir,
      cwd,
      bundledPluginDirs: dist.bundledPluginDirs,
    });
    expect(loaded.plan).not.toHaveProperty("harnesses");
    expect(loaded.plan.bindings).not.toHaveProperty("harness");
    expect(loaded.extensions.map((extension) => extension.name)).toContain("legacy-tui");
  });
});

const WORKER_CONTRACT = "duya.harness.worker/v1";

function writeAltWorker(
  dataDir: string,
  options: { capability?: string; trustTier?: string; extraProvides?: unknown[] } = {},
): void {
  const plugin = path.join(dataDir, "plugins", "alt-worker");
  mkdirSync(plugin, { recursive: true });
  writeFileSync(path.join(plugin, "worker.mjs"), "export {};\n");
  writeFileSync(path.join(plugin, "duya-plugin.json"), JSON.stringify({
    schemaVersion: 1,
    id: "fixture:alt-worker",
    version: "0.1.0",
    agent: {
      name: "alt-worker",
      harnessName: "alt-worker",
      version: "0.1.0",
      entrypoint: { program: "node", args: ["./worker.mjs"] },
      protocol: { id: "fixture.alt-worker/v1" },
    },
    contracts: {
      provides: [
        {
          kind: "harness",
          id: options.capability ?? WORKER_CONTRACT,
          harnessName: "alt-worker",
          priority: 200,
          trustTier: options.trustTier ?? "in-process-trusted",
        },
        ...(options.extraProvides ?? []),
      ],
    },
  }));
}

function spawnAllowList(dist: ReturnType<typeof resolveCliDistribution>): string[] | null | undefined {
  return dist.grants.find((rule) =>
    rule.resource_pattern === "/actors" && rule.constraints.allowed_harnesses)?.constraints.allowed_harnesses;
}

describe("fixture:alt-worker contract binding", () => {
  function distribute(dataDir: string, config?: Record<string, unknown>) {
    mkdirSync(dataDir, { recursive: true });
    if (config) writeFileSync(path.join(dataDir, "plugins.json"), JSON.stringify(config));
    return resolveCliDistribution("ask", { dataDir });
  }

  it("self-binds the built-in worker contract when no external plugin is installed", () => {
    const dist = distribute(makeTempDir("duya-contract-self-"));
    expect(dist.contractResolution.diagnostics).toEqual([]);
    expect(dist.contractResolution.bindings.find((binding) => binding.slot === "worker")).toMatchObject({
      capability: WORKER_CONTRACT,
      providerPluginId: "builtin:duya-coding",
      harnessName: "duya-coding",
    });
    expect(dist.harnesses.map((harness) => harness.name)).toEqual(["duya-coding"]);
    expect(spawnAllowList(dist)).toEqual(["duya-coding"]);
    expect(dist.defaultHarnessName).toBe("duya-coding");
  });

  it("overrides the worker slot from contractBindings and keeps the built-in template granted", () => {
    const dataDir = makeTempDir("duya-contract-bind-");
    writeAltWorker(dataDir, {
      extraProvides: [
        { kind: "harness", id: "duya.harness.review/v1", harnessName: "alt-worker", priority: 10, trustTier: "in-process-trusted" },
        { kind: "resource", id: "duya.memory.store/v1" },
      ],
    });
    const dist = distribute(dataDir, { contractBindings: { [WORKER_CONTRACT]: "fixture:alt-worker" } });
    expect(dist.contractResolution.diagnostics).toEqual([]);
    expect(dist.contractResolution.bindings.find((binding) => binding.slot === "worker")).toMatchObject({
      providerPluginId: "fixture:alt-worker",
      harnessName: "alt-worker",
    });
    expect(dist.harnesses.map((harness) => harness.name)).toEqual(["duya-coding", "alt-worker"]);
    expect(dist.harnesses[0]?.spec.args).toEqual(expect.arrayContaining(["--delegate-harness", "alt-worker"]));
    expect(spawnAllowList(dist)).toEqual(["duya-coding", "alt-worker"]);
    expect(dist.defaultHarnessName).toBe("duya-coding");
  });

  it("falls back when the bound plugin provides /v2 instead of /v1", () => {
    const dataDir = makeTempDir("duya-contract-v2-");
    writeAltWorker(dataDir, { capability: "duya.harness.worker/v2" });
    const dist = distribute(dataDir, { contractBindings: { [WORKER_CONTRACT]: "fixture:alt-worker" } });
    expect(dist.contractResolution.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "CONTRACT_BINDING_VERSION_MISMATCH",
    ]);
    expect(dist.contractResolution.bindings.find((binding) => binding.slot === "worker")?.providerPluginId)
      .toBe("builtin:duya-coding");
    expect(spawnAllowList(dist)).toEqual(["duya-coding"]);
    expect(dist.harnesses.map((harness) => harness.name)).toEqual(["duya-coding", "alt-worker"]);
    expect(dist.harnesses[0]?.spec.args).not.toContain("--delegate-harness");
  });

  it("does not register a sandbox-iframe plugin as a harness template", () => {
    const dataDir = makeTempDir("duya-contract-trust-");
    writeAltWorker(dataDir, { trustTier: "sandbox-iframe" });
    const dist = distribute(dataDir, { contractBindings: { [WORKER_CONTRACT]: "fixture:alt-worker" } });
    expect(dist.contractResolution.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "HARNESS_TRUST_REJECTED",
    ]);
    expect(dist.harnesses.map((harness) => harness.name)).toEqual(["duya-coding"]);
    expect(dist.contractResolution.bindings.find((binding) => binding.slot === "worker")?.providerPluginId)
      .toBe("builtin:duya-coding");
    expect(spawnAllowList(dist)).toEqual(["duya-coding"]);
  });

  it("falls back when contractBindings names a plugin that is not installed", () => {
    const dist = distribute(makeTempDir("duya-contract-dangling-"), {
      contractBindings: { [WORKER_CONTRACT]: "fixture:alt-worker" },
    });
    expect(dist.contractResolution.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "CONTRACT_BINDING_MISSING",
    ]);
    expect(dist.contractResolution.bindings.find((binding) => binding.slot === "worker")?.providerPluginId)
      .toBe("builtin:duya-coding");
    expect(dist.harnesses.map((harness) => harness.name)).toEqual(["duya-coding"]);
    expect(spawnAllowList(dist)).toEqual(["duya-coding"]);
  });

  it("keeps the pinned built-in binding when that plugin id is listed as disabled", () => {
    const dist = distribute(makeTempDir("duya-contract-pinned-"), {
      disabled: ["builtin:duya-coding"],
    });
    expect(dist.contractResolution.diagnostics).toEqual([]);
    expect(dist.contractResolution.bindings.find((binding) => binding.slot === "worker")?.providerPluginId)
      .toBe("builtin:duya-coding");
    expect(dist.harnesses.map((harness) => harness.name)).toEqual(["duya-coding"]);
  });

  it("treats a disabled binding target as a fallback, not a startup failure", () => {
    const dataDir = makeTempDir("duya-contract-disabled-");
    writeAltWorker(dataDir);
    const dist = distribute(dataDir, {
      disabled: ["fixture:alt-worker"],
      contractBindings: { [WORKER_CONTRACT]: "fixture:alt-worker" },
    });
    expect(dist.contractResolution.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "CONTRACT_BINDING_DISABLED",
    ]);
    expect(dist.harnesses.map((harness) => harness.name)).toEqual(["duya-coding"]);
    expect(spawnAllowList(dist)).toEqual(["duya-coding"]);
  });
});
