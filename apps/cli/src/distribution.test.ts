import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInitialProjection } from "@duya/agent-coding/presentation";
import {
  HARNESS_CONTRACT_BINDINGS_ENV,
  readConsumerBindingPlanFromEnv,
} from "@duya/plugin";
import { dreamingPluginActive, resolveCliDistribution } from "./distribution.js";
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
  it("keeps a workspace-declared Harness and executable contributions inactive until the user authorizes its directory", async () => {
    vi.stubEnv("DUYA_BUNDLED_PLUGINS_DIR", "");
    const dataDir = makeTempDir("duya-dist-user-");
    const cwd = makeTempDir("duya-dist-workspace-");
    const workspaceState = path.join(cwd, ".duya");
    writeAltWorker(workspaceState);
    writeFileSync(path.join(workspaceState, "plugins.json"), JSON.stringify({
      trusted: ["fixture:alt-worker"],
      defaultHarness: "alt-worker",
    }));
    writeFileSync(path.join(dataDir, "plugins.json"), JSON.stringify({
      trusted: ["fixture:alt-worker"],
    }));
    const blocked = await resolveCliDistribution("ask", { dataDir, cwd });
    expect(blocked.harnesses).toEqual([]);
    expect(blocked.defaultHarnessName).toBeNull();
    expect(blocked.bindingPlan.inactivePlugins).toContainEqual(expect.objectContaining({
      pluginId: "fixture:alt-worker", reason: "execution_unauthorized",
    }));

    writeFileSync(path.join(dataDir, "plugins.json"), JSON.stringify({
      trusted: [`fixture:alt-worker@${path.join(workspaceState, "plugins", "alt-worker")}`],
    }));
    const authorized = await resolveCliDistribution("ask", { dataDir, cwd });
    expect(authorized.defaultHarnessName).toBe("alt-worker");
  });

  it("uses the Coding Agent's two permission modes for new sessions", async () => {
    const policies = (grants: Awaited<ReturnType<typeof resolveCliDistribution>>["grants"]) =>
      Object.fromEntries(grants.map(({ resource_pattern, policy }) => [resource_pattern, policy]));

    expect(policies((await resolveCliDistribution()).grants)).toEqual({
      "/models/*": "allow",
      "/actors": "allow",
      "/actors/*": "allow",
      "/fs": "allow",
      "/process": "ask",
      "/ext/mcp/*": "ask",
    });
    expect(policies((await resolveCliDistribution("auto-approve")).grants)).toEqual({
      "/models/*": "allow",
      "/actors": "allow",
      "/actors/*": "allow",
      "/fs": "allow",
      "/process": "allow",
      "/ext/mcp/*": "allow",
    });
    for (const mode of ["ask", "auto-approve"] as const) {
      const grants = (await resolveCliDistribution(mode)).grants;
      const spawnGrants = grants.filter(
        rule => rule.resource_pattern === "/actors" && rule.actions.includes("spawn"),
      );
      expect(spawnGrants).toHaveLength(1);
      expect(spawnGrants[0]).toMatchObject({
        actions: ["spawn"],
        constraints: { allowed_harnesses: ["duya-coding", "duya-coordinator"] },
      });
      expect(grants.find(rule => rule.resource_pattern === "/actors/*")?.actions)
        .toEqual(["send", "wait", "cancel", "kill", "read_entries"]);
    }
  });

  it("disables a bundled Agent and its worker templates without a CLI change", async () => {
    const dataDir = makeTempDir("duya-dist-disabled-");
    writeFileSync(path.join(dataDir, "plugins.json"), JSON.stringify({
      disabled: ["builtin:duya-coordinator"],
    }));
    const dist = await resolveCliDistribution("ask", { dataDir });
    expect(dist.harnesses.map(harness => harness.name)).toEqual(["duya-coding"]);
    const loaded = await loadTuiPluginsFromDisk({ dataDir, bundledPluginDirs: dist.bundledPluginDirs });
    expect(loaded.extensions).toHaveLength(1);
    expect(loaded.extensions[0]?.name).toBe("duya.agent-coding.tui");
  });

  it("discovers Dreaming but excludes it from the active plan when disabled", async () => {
    const dataDir = makeTempDir("duya-dist-dreaming-");
    expect((await resolveCliDistribution("ask", { dataDir })).bindingPlan.activePluginIds).toContain("builtin:duya-dreaming");
    writeFileSync(path.join(dataDir, "plugins.json"), JSON.stringify({ disabled: ["builtin:duya-dreaming"] }));
    expect((await resolveCliDistribution("ask", { dataDir })).bindingPlan.activePluginIds).not.toContain("builtin:duya-dreaming");
    expect(dreamingPluginActive(dataDir, dataDir)).toBe(false);
    writeFileSync(path.join(dataDir, "plugins.json"), "{");
    expect(dreamingPluginActive(dataDir, dataDir)).toBe(false);
  });

  it("prevents external contracts from claiming a distribution-owned worker", async () => {
    const dataDir = makeTempDir("duya-dist-owned-worker-");
    writeAltWorker(dataDir, { harnessName: "duya-cli-worker" });
    writeFileSync(path.join(dataDir, "plugins.json"), JSON.stringify({ trusted: ["fixture:alt-worker"] }));
    const dist = await resolveCliDistribution("ask", { dataDir });
    expect(dist.harnesses.filter(h => h.name === "duya-cli-worker")).toHaveLength(1);
    expect(dist.harnessProtocols.has("duya-cli-worker")).toBe(false);
    expect(dist.contractResolution.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "HARNESS_NAME_CONFLICT", pluginId: "fixture:alt-worker" }),
    ]));
  });

  it("loads built-in Agent terminal presentations through their manifests", async () => {
    const root = makeTempDir("duya-dist-");
    const dataDir = path.join(root, "data");
    const cwd = path.join(root, "ws");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });

    const dist = await resolveCliDistribution();
    expect(dist.defaultHarnessName).toBe("duya-coding");
    expect(dist.defaultProtocol).toBe("duya.coding/v1");
    expect(dist.defaultTraits).toContain("duya.conversation/v1");
    expect(dist.harnesses.map((h) => h.name)).toEqual([
      "duya-coding",
      "duya-coordinator",
      "duya-coordinator-worker",
      "duya-cli-worker",
    ]);
    expect(dist.bundledPluginDirs).toHaveLength(3);

    const loaded = await loadTuiPluginsFromDisk({
      dataDir,
      cwd,
      bundledPluginDirs: dist.bundledPluginDirs,
    });
    expect(loaded.diagnostics).toEqual([]);
    expect(loaded.extensions.map(item => item.name)).toHaveLength(2);
    const activated = activateTui({
      plan: loaded.plan,
      extraExtensions: loaded.extensions,
      capabilities: { images: null, hyperlinks: false },
    });
    expect(activated.shell?.id).toBe("builtin.session");
    expect(activated.registry.resolveTraits("duya.coding/v1", [])).toEqual(dist.defaultTraits);

    expect(activated.registry.resolveProtocolExtension("duya.coordinator/v1")?.protocol).toBe("duya.coordinator/v1");

    // Coding presentation follows the Actor protocol.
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
    const dist = await resolveCliDistribution();
    const loaded = await loadTuiPluginsFromDisk({ bundledPluginDirs: dist.bundledPluginDirs });
    expect(loaded.plan.uiExtensions?.map(entry => entry.pluginId)).toContain("builtin:duya-coding");
    expect(loaded.extensions.map(extension => extension.name)).toContain("duya.agent-coding.tui");
  });

  it("ignores a legacy harness binding and loads an approved TUI contribution", async () => {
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

    const dist = await resolveCliDistribution();
    expect(dist.harnesses.map((harness) => harness.name)).toEqual([
      "duya-coding",
      "duya-coordinator",
      "duya-coordinator-worker",
      "duya-cli-worker",
    ]);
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
const COORDINATOR_CONTRACT = "duya.harness.coordinator/v1";

function writeAltWorker(
  dataDir: string,
  options: { capability?: string; trustTier?: string; extraProvides?: unknown[]; harnessName?: string } = {},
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
      harnessName: options.harnessName ?? "alt-worker",
      version: "0.1.0",
      entrypoint: { program: "node", args: ["./worker.mjs"] },
      protocol: { id: "fixture.alt-worker/v1" },
    },
    contracts: {
      provides: [
        {
          kind: "harness",
          id: options.capability ?? WORKER_CONTRACT,
          harnessName: options.harnessName ?? "alt-worker",
          priority: 200,
          trustTier: options.trustTier ?? "in-process-trusted",
        },
        ...(options.extraProvides ?? []),
      ],
    },
  }));
}

function spawnAllowList(dist: Awaited<ReturnType<typeof resolveCliDistribution>>): string[] | null | undefined {
  return dist.grants.find((rule) =>
    rule.resource_pattern === "/actors" && rule.constraints.allowed_harnesses)?.constraints.allowed_harnesses;
}

describe("fixture:alt-worker contract binding", () => {
  async function distribute(dataDir: string, config?: Record<string, unknown>) {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(path.join(dataDir, "plugins.json"), JSON.stringify({
      trusted: ["fixture:alt-worker", "fixture:coordinator", "fixture:broken-coordinator", "fixture:missing-entry"],
      ...config,
    }));
    return resolveCliDistribution("ask", { dataDir });
  }

  it("mutually binds builtin:duya-coding and builtin:duya-coordinator via AGENT_CONTRACT_BINDINGS with zero diagnostics", async () => {
    const dist = await distribute(makeTempDir("duya-contract-self-"));
    expect(dist.contractResolution.diagnostics).toEqual([]);
    expect(dist.contractResolution.bindings.find((binding) => binding.consumerPluginId === "builtin:duya-coding" && binding.slot === "worker")).toMatchObject({
      capability: WORKER_CONTRACT,
      providerPluginId: "builtin:duya-coding",
      harnessName: "duya-coding",
    });
    expect(dist.contractResolution.bindings.find((binding) => binding.consumerPluginId === "builtin:duya-coding" && binding.slot === "coordinator")).toMatchObject({
      capability: COORDINATOR_CONTRACT,
      providerPluginId: "builtin:duya-coordinator",
      harnessName: "duya-coordinator",
    });
    expect(dist.contractResolution.bindings.find((binding) => binding.consumerPluginId === "builtin:duya-coordinator" && binding.slot === "coding_worker")).toMatchObject({
      capability: WORKER_CONTRACT,
      providerPluginId: "builtin:duya-coding",
      harnessName: "duya-coding",
    });
    expect(dist.harnesses.map((harness) => harness.name)).toEqual([
      "duya-coding",
      "duya-coordinator",
      "duya-coordinator-worker",
      "duya-cli-worker",
    ]);
    const codingPlan = readConsumerBindingPlanFromEnv(
      dist.harnesses.find((h) => h.name === "duya-coding")?.spec.env,
    );
    const coordinatorPlan = readConsumerBindingPlanFromEnv(
      dist.harnesses.find((h) => h.name === "duya-coordinator")?.spec.env,
    );
    expect(codingPlan?.slots.coordinator?.harnessName).toBe("duya-coordinator");
    expect(coordinatorPlan?.slots.coding_worker?.harnessName).toBe("duya-coding");
    expect(coordinatorPlan?.slots.reviewer?.harnessName).toBe("duya-coding");
    expect(spawnAllowList(dist)).toEqual(["duya-coding", "duya-coordinator"]);
    expect(dist.defaultHarnessName).toBe("duya-coding");
  });

  it("limits the spawn grant to the selected Contract targets", async () => {
    const dataDir = makeTempDir("duya-contract-bind-");
    writeAltWorker(dataDir, {
      extraProvides: [
        { kind: "harness", id: "duya.harness.review/v1", harnessName: "alt-worker", priority: 10, trustTier: "in-process-trusted" },
        { kind: "resource", id: "duya.memory.store/v1" },
      ],
    });
    const dist = await distribute(dataDir, { contractBindings: { [WORKER_CONTRACT]: "fixture:alt-worker" } });
    expect(dist.contractResolution.diagnostics).toEqual([]);
    expect(dist.contractResolution.bindings.find((binding) => binding.slot === "worker")).toMatchObject({
      providerPluginId: "fixture:alt-worker",
      harnessName: "alt-worker",
    });
    expect(dist.harnesses.map((harness) => harness.name)).toEqual([
      "duya-coding",
      "duya-coordinator",
      "alt-worker",
      "duya-coordinator-worker",
      "duya-cli-worker",
    ]);
    // Generic env injection replaces the legacy Coding-only `--delegate-harness` flag.
    expect(dist.harnesses[0]?.spec.args).not.toContain("--delegate-harness");
    const codingPlan = readConsumerBindingPlanFromEnv(dist.harnesses[0]?.spec.env);
    expect(codingPlan?.slots.worker).toMatchObject({
      capability: WORKER_CONTRACT,
      providerPluginId: "fixture:alt-worker",
      harnessName: "alt-worker",
    });
    expect(spawnAllowList(dist)).toEqual(["alt-worker", "duya-coordinator"]);
    expect(dist.defaultHarnessName).toBe("duya-coding");
  });

  it("falls back when the bound plugin provides /v2 instead of /v1", async () => {
    const dataDir = makeTempDir("duya-contract-v2-");
    writeAltWorker(dataDir, { capability: "duya.harness.worker/v2" });
    const dist = await distribute(dataDir, { contractBindings: { [WORKER_CONTRACT]: "fixture:alt-worker" } });
    expect(new Set(dist.contractResolution.diagnostics.map((diagnostic) => diagnostic.code))).toEqual(
      new Set(["CONTRACT_BINDING_VERSION_MISMATCH"]),
    );
    expect(dist.contractResolution.bindings.find((binding) => binding.slot === "worker")?.providerPluginId)
      .toBe("builtin:duya-coding");
    expect(spawnAllowList(dist)).toEqual(["duya-coding", "duya-coordinator"]);
    expect(dist.harnesses.map((harness) => harness.name)).toEqual([
      "duya-coding",
      "duya-coordinator",
      "alt-worker",
      "duya-coordinator-worker",
      "duya-cli-worker",
    ]);
    const codingPlan = readConsumerBindingPlanFromEnv(dist.harnesses[0]?.spec.env);
    expect(codingPlan?.slots.worker?.harnessName).toBe("duya-coding");
  });

  it("does not register a sandbox-iframe plugin as a harness template", async () => {
    const dataDir = makeTempDir("duya-contract-trust-");
    writeAltWorker(dataDir, { trustTier: "sandbox-iframe" });
    const dist = await distribute(dataDir, { contractBindings: { [WORKER_CONTRACT]: "fixture:alt-worker" } });
    expect(dist.contractResolution.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "HARNESS_TRUST_REJECTED",
    ]);
    expect(dist.harnesses.map((harness) => harness.name)).toEqual([
      "duya-coding",
      "duya-coordinator",
      "duya-coordinator-worker",
      "duya-cli-worker",
    ]);
    expect(dist.contractResolution.bindings.find((binding) => binding.slot === "worker")?.providerPluginId)
      .toBe("builtin:duya-coding");
    expect(spawnAllowList(dist)).toEqual(["duya-coding", "duya-coordinator"]);
  });

  it("falls back when contractBindings names a plugin that is not installed", async () => {
    const dist = await distribute(makeTempDir("duya-contract-dangling-"), {
      contractBindings: { [WORKER_CONTRACT]: "fixture:alt-worker" },
    });
    expect(new Set(dist.contractResolution.diagnostics.map((diagnostic) => diagnostic.code))).toEqual(
      new Set(["CONTRACT_BINDING_MISSING"]),
    );
    expect(dist.contractResolution.bindings.find((binding) => binding.slot === "worker")?.providerPluginId)
      .toBe("builtin:duya-coding");
    expect(dist.harnesses.map((harness) => harness.name)).toEqual([
      "duya-coding",
      "duya-coordinator",
      "duya-coordinator-worker",
      "duya-cli-worker",
    ]);
    expect(spawnAllowList(dist)).toEqual(["duya-coding", "duya-coordinator"]);
  });

  it("removes a disabled preinstalled Harness from the Contract plan and default selection", async () => {
    const dist = await distribute(makeTempDir("duya-contract-disabled-builtin-"), {
      disabled: ["builtin:duya-coding"],
    });
    expect(dist.contractResolution.diagnostics).toHaveLength(2);
    expect(dist.contractResolution.diagnostics.every(diagnostic => diagnostic.code === "CONTRACT_UNBOUND")).toBe(true);
    expect(dist.contractResolution.bindings.some(binding => binding.providerPluginId === "builtin:duya-coding")).toBe(false);
    expect(dist.harnesses.map(harness => harness.name)).toEqual([
      "duya-coordinator", "duya-coordinator-worker", "duya-cli-worker",
    ]);
    expect(dist.defaultHarnessName).toBe("duya-coordinator");
  });

  it("treats a disabled binding target as a fallback, not a startup failure", async () => {
    const dataDir = makeTempDir("duya-contract-disabled-");
    writeAltWorker(dataDir);
    const dist = await distribute(dataDir, {
      disabled: ["fixture:alt-worker"],
      contractBindings: { [WORKER_CONTRACT]: "fixture:alt-worker" },
    });
    expect(new Set(dist.contractResolution.diagnostics.map((diagnostic) => diagnostic.code))).toEqual(
      new Set(["CONTRACT_BINDING_DISABLED"]),
    );
    expect(dist.harnesses.map((harness) => harness.name)).toEqual([
      "duya-coding",
      "duya-coordinator",
      "duya-coordinator-worker",
      "duya-cli-worker",
    ]);
    expect(spawnAllowList(dist)).toEqual(["duya-coding", "duya-coordinator"]);
  });

  it("injects consumer-scoped bindings into external harnesses and supports independent slotBindings", async () => {
    const dataDir = makeTempDir("duya-contract-coordinator-");
    writeAltWorker(dataDir);

    const dreamingDir = path.join(dataDir, "plugins", "dreaming");
    mkdirSync(dreamingDir, { recursive: true });
    writeFileSync(path.join(dreamingDir, "duya-plugin.json"), JSON.stringify({
      schemaVersion: 1,
      id: "fixture:dreaming",
      version: "0.1.0",
      contracts: {
        provides: [{
          kind: "resource",
          id: "duya.memory.read/v1",
          resource: "/ext/memory/dreaming",
          actions: ["query"],
        }],
      },
    }));

    const coordDir = path.join(dataDir, "plugins", "coordinator");
    mkdirSync(coordDir, { recursive: true });
    writeFileSync(path.join(coordDir, "coord.mjs"), "export {};\n");
    writeFileSync(path.join(coordDir, "duya-plugin.json"), JSON.stringify({
      schemaVersion: 1,
      id: "fixture:coordinator",
      version: "0.1.0",
      agent: {
        name: "coordinator",
        harnessName: "fixture-coordinator",
        version: "0.1.0",
        trustTier: "in-process-trusted",
        entrypoint: { program: "node", args: ["./coord.mjs"] },
        protocol: { id: "fixture.coordinator/v1" },
      },
      contracts: {
        consumes: [
          { slot: "coding", capability: WORKER_CONTRACT, optional: false },
          { slot: "memory", capability: "duya.memory.read/v1", optional: true },
        ],
      },
    }));

    // Select both fixture providers while Coding keeps its own built-in `worker` slot.
    const dist = await distribute(dataDir, {
      slotBindings: {
        "fixture:coordinator": { coding: "fixture:alt-worker", memory: "fixture:dreaming" },
      },
    });

    expect(dist.contractResolution.diagnostics).toEqual([]);
    expect(dist.harnesses.map((h) => h.name)).toEqual([
      "duya-coding",
      "duya-coordinator",
      "alt-worker",
      "fixture-coordinator",
      "duya-coordinator-worker",
      "duya-cli-worker",
    ]);

    const codingHarness = dist.harnesses.find((h) => h.name === "duya-coding")!;
    const coordHarness = dist.harnesses.find((h) => h.name === "fixture-coordinator")!;
    expect(codingHarness.spec.env[HARNESS_CONTRACT_BINDINGS_ENV]).toBeDefined();
    expect(coordHarness.spec.env[HARNESS_CONTRACT_BINDINGS_ENV]).toBeDefined();

    const codingPlan = readConsumerBindingPlanFromEnv(codingHarness.spec.env);
    const coordPlan = readConsumerBindingPlanFromEnv(coordHarness.spec.env);
    expect(codingPlan?.slots.worker?.providerPluginId).toBe("builtin:duya-coding");
    expect(coordPlan?.slots.coding?.providerPluginId).toBe("fixture:alt-worker");
    expect(coordPlan?.slots.memory).toMatchObject({
      kind: "resource",
      providerPluginId: "fixture:dreaming",
      resource: "/ext/memory/dreaming",
    });

    // Contract slots describe the binding; a Host must independently authorize memory.
    expect(coordHarness.contractSlots?.coding).toMatchObject({
      slot: "coding",
      harness_template: "alt-worker",
      provider_plugin_id: "fixture:alt-worker",
    });
    expect(coordHarness.contractSlots?.memory).toMatchObject({
      slot: "memory",
      kind: "resource",
      resource: "/ext/memory/dreaming",
    });
    const coordGrants = dist.harnessGrants["fixture-coordinator"];
    expect(coordGrants).toBeDefined();
    expect(coordGrants?.find((g) => g.resource_pattern === "/actors" && g.actions.includes("spawn")))
      .toMatchObject({
        actions: ["spawn"],
        constraints: { allowed_harnesses: ["alt-worker"] },
      });
    expect(coordGrants?.find((g) => g.resource_pattern === "/ext/memory/dreaming")).toBeUndefined();
  });

  it("blocks activation of harnesses with missing required dependencies or unresolvable entrypoints", async () => {
    const dataDir = makeTempDir("duya-contract-required-");
    const brokenCoord = path.join(dataDir, "plugins", "broken-coordinator");
    mkdirSync(brokenCoord, { recursive: true });
    writeFileSync(path.join(brokenCoord, "coord.mjs"), "export {};\n");
    writeFileSync(path.join(brokenCoord, "duya-plugin.json"), JSON.stringify({
      schemaVersion: 1,
      id: "fixture:broken-coordinator",
      version: "0.1.0",
      agent: {
        name: "broken-coordinator",
        harnessName: "broken-coordinator",
        version: "0.1.0",
        trustTier: "in-process-trusted",
        entrypoint: { program: "node", args: ["./coord.mjs"] },
        protocol: { id: "fixture.broken-coordinator/v1" },
      },
      contracts: {
        consumes: [{ slot: "missing", capability: "duya.nonexistent/v1", optional: false }],
      },
    }));

    // Missing entrypoint file prevents activation and triggers fallback instead of a broken binding.
    const badEntry = path.join(dataDir, "plugins", "missing-entry");
    mkdirSync(badEntry, { recursive: true });
    writeFileSync(path.join(badEntry, "duya-plugin.json"), JSON.stringify({
      schemaVersion: 1,
      id: "fixture:missing-entry",
      version: "0.1.0",
      agent: {
        name: "missing-entry",
        harnessName: "missing-entry",
        version: "0.1.0",
        entrypoint: { program: "node", args: ["./does-not-exist.mjs"] },
        protocol: { id: "fixture.missing-entry/v1" },
      },
      contracts: {
        provides: [{ kind: "harness", id: WORKER_CONTRACT, harnessName: "missing-entry", priority: 500, trustTier: "in-process-trusted" }],
      },
    }));

    const dist = await distribute(dataDir, {
      contractBindings: { [WORKER_CONTRACT]: "fixture:missing-entry" },
    });

    expect(dist.harnesses.map((h) => h.name)).toEqual([
      "duya-coding",
      "duya-coordinator",
      "duya-coordinator-worker",
      "duya-cli-worker",
    ]);
    expect(dist.bindingPlan.inactivePlugins).toEqual([
      expect.objectContaining({ pluginId: "fixture:broken-coordinator", reason: "required_contract_missing" }),
      expect.objectContaining({ pluginId: "fixture:missing-entry", reason: "entrypoint_unresolved" }),
    ]);
    expect(dist.bindingPlan.consumers["builtin:duya-coding"]?.slots.worker?.providerPluginId)
      .toBe("builtin:duya-coding");
    expect(dist.contractResolution.diagnostics.map((d) => d.code)).toEqual(
      expect.arrayContaining(["HARNESS_ENTRY_UNRESOLVED", "CONTRACT_REQUIRED_MISSING", "CONTRACT_BINDING_INACTIVE"]),
    );
  });
});
