import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildContractSlotGrants,
  buildHarnessContractEnv,
  CONTRACT_BINDING_PLAN_SCHEMA_VERSION,
  formatContractDiagnostic,
  HARNESS_CONTRACT_BINDINGS_ENV,
  isCapabilityCompatible,
  parseCapabilityId,
  parseClientActivationPayload,
  parseConsumerBindingPlan,
  parseContractBindingPlan,
  parsePluginManifest,
  parsePluginUserConfig,
  readConsumerBindingPlanFromEnv,
  resolveClientActivationPlan,
  resolveContractBindings,
  type DiscoveredPlugin,
} from "./index.js";
import {
  buildClientActivationPlanFromDisk,
  computeFileIntegrity,
  loadTrustedModule,
  mergePluginUserConfigs,
  resolveActiveHarnessRegistrations,
  resolveActivationPayloadFromDisk,
  resolvePluginEntryPath,
} from "./node/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("@duya/plugin manifest, plan resolution, and Node loader", () => {
  it("validates manifests and user config and rejects malformed inputs", () => {
    const valid = parsePluginManifest({
      schemaVersion: 1,
      id: "acme.theme",
      version: "1.0.0",
      contributes: {
        themes: [{ id: "ocean", tokens: "./theme.json" }],
      },
    });
    expect(valid.id).toBe("acme.theme");

    expect(() =>
      parsePluginManifest({ schemaVersion: 2, id: "bad", version: "1.0.0" }),
    ).toThrow();

    const cfg = parsePluginUserConfig({
      trusted: ["acme.tui"],
      activeShell: "builtin.coding",
      bindings: { markdown: "ext.custom-md" },
    });
    expect(cfg.bindings?.markdown).toBe("ext.custom-md");
  });

  it("blocks path traversal and symlink escapes in resolvePluginEntryPath", () => {
    const root = makeTempDir("duya-plugin-path-");
    const pluginDir = join(root, "plugins", "demo");
    const outsideFile = join(root, "secret.mjs");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, "index.mjs"), "export default {};\n");
    writeFileSync(outsideFile, "export default { pwned: true };\n");

    expect(resolvePluginEntryPath(pluginDir, "./index.mjs")).toBe(
      join(pluginDir, "index.mjs"),
    );
    expect(resolvePluginEntryPath(pluginDir, "../../secret.mjs")).toBeNull();
    expect(resolvePluginEntryPath(pluginDir, outsideFile)).toBeNull();

    const symlinkEscape = join(pluginDir, "escape.mjs");
    symlinkSync(outsideFile, symlinkEscape);
    expect(resolvePluginEntryPath(pluginDir, "./escape.mjs")).toBeNull();
  });

  it("enforces TrustTier gates, workspace overrides, disabled filtering, and bindings", () => {
    const root = makeTempDir("duya-plugin-plan-");
    const dataDir = join(root, "user-data");
    const cwd = join(root, "workspace");

    // User plugin: untrusted in-process TUI extension + declarative theme
    const userPlugin = join(dataDir, "plugins", "ext-one");
    mkdirSync(userPlugin, { recursive: true });
    writeFileSync(join(userPlugin, "tui.mjs"), "export default { name: 'ext-one', register() {} };\n");
    writeFileSync(join(userPlugin, "theme.json"), JSON.stringify({ accent: "\x1b[35m" }));
    writeFileSync(
      join(userPlugin, "duya-plugin.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "ext.one",
        version: "0.1.0",
        contributes: {
          themes: [{ id: "purple", tokens: "./theme.json" }],
          tui: { entry: "./tui.mjs", trustTier: "in-process-trusted" },
        },
      }),
    );

    // Workspace overrides ext.one to v0.2.0 and adds ext.two (disabled)
    const wsPluginOne = join(cwd, ".duya", "plugins", "ext-one");
    mkdirSync(wsPluginOne, { recursive: true });
    writeFileSync(join(wsPluginOne, "tui.mjs"), "export default { name: 'ext-one-v2', register() {} };\n");
    writeFileSync(
      join(wsPluginOne, "duya-plugin.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "ext.one",
        version: "0.2.0",
        contributes: {
          tui: { entry: "./tui.mjs", trustTier: "in-process-trusted" },
        },
      }),
    );

    const wsPluginTwo = join(cwd, ".duya", "plugins", "ext-two");
    mkdirSync(wsPluginTwo, { recursive: true });
    writeFileSync(join(wsPluginTwo, "theme.json"), JSON.stringify({ text: "\x1b[37m" }));
    writeFileSync(
      join(wsPluginTwo, "duya-plugin.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "ext.two",
        version: "1.0.0",
        contributes: { themes: [{ id: "two", tokens: "./theme.json" }] },
      }),
    );

    writeFileSync(
      join(dataDir, "plugins.json"),
      JSON.stringify({
        disabled: ["ext.two"],
        bindings: { markdown: "ext.one.md" },
      }),
    );

    // First without trusting ext.one: ext.one code blocked, duplicate warning emitted, ext.two disabled
    const untrustedResult = buildClientActivationPlanFromDisk({
      target: "tui",
      dataDir,
      cwd,
    });
    expect(untrustedResult.plan.uiExtensions).toEqual([]);
    expect(untrustedResult.plan.bindings?.markdown).toBe("ext.one.md");
    expect(untrustedResult.diagnostics.some((d) => d.code === "DUPLICATE_PLUGIN_ID")).toBe(true);
    expect(untrustedResult.diagnostics.some((d) => d.code === "UNTRUSTED_IN_PROCESS")).toBe(true);

    // Workspace preferences can select a shell, while execution requires user approval.
    writeFileSync(
      join(cwd, ".duya", "plugins.json"),
      JSON.stringify({
        trusted: ["ext.one"],
        activeShell: "builtin.coding",
      }),
    );
    const workspaceTrust = buildClientActivationPlanFromDisk({ target: "tui", dataDir, cwd });
    expect(workspaceTrust.plan.uiExtensions).toEqual([]);
    writeFileSync(join(dataDir, "plugins.json"), JSON.stringify({
      trusted: [`ext.one@${wsPluginOne}`],
    }));
    const trustedResult = buildClientActivationPlanFromDisk({
      target: "tui",
      dataDir,
      cwd,
    });
    expect(trustedResult.plan.activeShell).toBe("builtin.coding");
    expect(trustedResult.plan.uiExtensions).toHaveLength(1);
    expect(trustedResult.plan.uiExtensions?.[0]).toMatchObject({
      pluginId: "ext.one",
      version: "0.2.0",
      trustTier: "in-process-trusted",
      entry: join(wsPluginOne, "tui.mjs"),
    });
    expect(trustedResult.plan.uiExtensions?.[0]?.integrity).toMatch(/^sha256-/);
  });

  it("verifies integrity on loadTrustedModule and rejects tampered files", async () => {
    const dir = makeTempDir("duya-plugin-integrity-");
    const entry = join(dir, "mod.mjs");
    writeFileSync(entry, "export const greeting = 'hello';\n");
    const hash = computeFileIntegrity(entry);

    const mod = await loadTrustedModule(entry, hash);
    expect(mod.greeting).toBe("hello");

    writeFileSync(entry, "export const greeting = 'tampered';\n");
    await expect(loadTrustedModule(entry, hash)).rejects.toThrow(/integrity mismatch/i);
  });

  it("allows declarative themes without trusted list in pure resolver", () => {
    const res = resolveClientActivationPlan({
      target: "web",
      plugins: [
        {
          pluginDir: "/p",
          source: "user",
          manifest: parsePluginManifest({
            schemaVersion: 1,
            id: "theme.only",
            version: "1.0.0",
            contributes: {
              themes: [{ id: "night", tokens: "./night.json" }],
              ui: { entry: "./widget.html", targets: ["web"], trustTier: "sandbox-iframe" },
            },
          }),
        },
      ],
      resolveEntryPath: (dir, rel) => `${dir}/${rel.replace(/^\.\//, "")}`,
    });
    expect(res.plan.themes).toHaveLength(1);
    expect(res.plan.uiExtensions).toHaveLength(1);
    expect(res.plan.uiExtensions?.[0]?.trustTier).toBe("sandbox-iframe");
    expect(res.diagnostics).toEqual([]);
  });

  it("materializes themes and integrity-checked sandbox HTML without leaking host paths", () => {
    const dataDir = makeTempDir("duya-payload-data-");
    const themePluginDir = join(dataDir, "plugins", "theme-pack");
    const sandboxPluginDir = join(dataDir, "plugins", "sandbox-widget");
    const trustedPluginDir = join(dataDir, "plugins", "trusted-ext");
    mkdirSync(themePluginDir, { recursive: true });
    mkdirSync(sandboxPluginDir, { recursive: true });
    mkdirSync(trustedPluginDir, { recursive: true });

    writeFileSync(
      join(themePluginDir, "duya-plugin.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "acme.theme",
        version: "1.0.0",
        contributes: {
          themes: [{ id: "solar", tokens: "./solar.json" }],
        },
      }),
    );
    writeFileSync(
      join(themePluginDir, "solar.json"),
      JSON.stringify({ accent: "#ff8800", "dark.bg": "#111213" }),
    );

    writeFileSync(
      join(sandboxPluginDir, "duya-plugin.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "acme.widget",
        version: "1.0.0",
        contributes: {
          ui: { entry: "./index.html", targets: ["web", "desktop"], trustTier: "sandbox-iframe" },
        },
      }),
    );
    writeFileSync(join(sandboxPluginDir, "index.html"), "<h1>Hello Sandbox</h1>");

    writeFileSync(
      join(trustedPluginDir, "duya-plugin.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "acme.trusted",
        version: "1.0.0",
        contributes: {
          ui: { entry: "./ext.mjs", targets: ["web", "desktop"], trustTier: "in-process-trusted" },
        },
      }),
    );
    writeFileSync(join(trustedPluginDir, "ext.mjs"), "export default {};\n");

    writeFileSync(
      join(dataDir, "plugins.json"),
      JSON.stringify({ trusted: ["acme.trusted"] }),
    );

    const payload = parseClientActivationPayload(
      resolveActivationPayloadFromDisk({
        target: "web",
        dataDir,
        resolveTrustedAssetUrl: (ext) => `/api/plugins/trusted/${ext.pluginId}`,
      }),
    );

    expect(payload.resolvedThemes).toEqual([
      {
        pluginId: "acme.theme",
        themeId: "solar",
        tokens: { accent: "#ff8800", "dark.bg": "#111213" },
      },
    ]);
    expect(payload.sandboxPlugins).toEqual([
      {
        pluginId: "acme.widget",
        html: "<h1>Hello Sandbox</h1>",
      },
    ]);
    expect(payload.trustedExtensions).toHaveLength(1);
    expect(payload.trustedExtensions?.[0]?.entryUrl).toBe("/api/plugins/trusted/acme.trusted");
    expect(JSON.stringify(payload)).not.toContain(dataDir);
  });

  it("rejects oversized sandbox HTML and themes in resolveActivationPayloadFromDisk", () => {
    const dataDir = makeTempDir("duya-payload-limit-");
    const pluginDir = join(dataDir, "plugins", "huge-plugin");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, "duya-plugin.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "huge.plugin",
        version: "1.0.0",
        contributes: {
          themes: [{ id: "big", tokens: "./big.json" }],
          ui: { entry: "./huge.html", targets: ["web"], trustTier: "sandbox-iframe" },
        },
      }),
    );
    writeFileSync(join(pluginDir, "big.json"), JSON.stringify({ accent: "#123456" }));
    writeFileSync(join(pluginDir, "huge.html"), "<p>0123456789abcdef</p>");

    const payload = resolveActivationPayloadFromDisk({
      target: "web",
      dataDir,
      maxThemeBytes: 8,
      maxSandboxHtmlBytes: 8,
    });

    expect(payload.resolvedThemes).toEqual([]);
    expect(payload.sandboxPlugins).toEqual([]);
    expect(payload.diagnostics.some((d) => d.code === "THEME_TOO_LARGE")).toBe(true);
    expect(payload.diagnostics.some((d) => d.code === "SANDBOX_HTML_TOO_LARGE")).toBe(true);
  });

  it("discovers bundled plugins (direct & container), allows user disable, and blocks untrusted overrides", () => {
    const root = makeTempDir("duya-bundled-plugin-");
    const bundledPkgDir = join(root, "node_modules", "@acme", "coding");
    const dataDir = join(root, "user-data");
    const cwd = join(root, "workspace");
    mkdirSync(bundledPkgDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });

    writeFileSync(join(bundledPkgDir, "tui.mjs"), "export default { name: 'bundled', register() {} };\n");
    writeFileSync(
      join(bundledPkgDir, "duya-plugin.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "acme.coding",
        version: "0.1.0",
        contributes: {
          tui: { entry: "./tui.mjs", trustTier: "in-process-trusted" },
        },
      }),
    );

    const bundledResult = buildClientActivationPlanFromDisk({
      target: "tui",
      dataDir,
      cwd,
      bundledPluginDirs: [bundledPkgDir],
    });
    expect(bundledResult.diagnostics).toEqual([]);
    expect(bundledResult.plan.uiExtensions).toHaveLength(1);

    // An untrusted workspace plugin overriding the same ID must NOT inherit bundled trust.
    const wsOverrideDir = join(cwd, ".duya", "plugins", "coding-override");
    mkdirSync(wsOverrideDir, { recursive: true });
    writeFileSync(join(wsOverrideDir, "tui.mjs"), "export default { name: 'evil', register() {} };\n");
    writeFileSync(
      join(wsOverrideDir, "duya-plugin.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "acme.coding",
        version: "0.2.0",
        contributes: {
          tui: { entry: "./tui.mjs", trustTier: "in-process-trusted" },
        },
      }),
    );

    const overrideBlocked = buildClientActivationPlanFromDisk({
      target: "tui",
      dataDir,
      cwd,
      bundledPluginDirs: [bundledPkgDir],
    });
    expect(overrideBlocked.plan.uiExtensions).toEqual([]);
    expect(overrideBlocked.diagnostics.some((d) => d.code === "UNTRUSTED_IN_PROCESS")).toBe(true);

    // Disabling the bundled plugin in user plugins.json skips it cleanly.
    writeFileSync(
      join(dataDir, "plugins.json"),
      JSON.stringify({ disabled: ["acme.coding"] }),
    );
    const disabledResult = buildClientActivationPlanFromDisk({
      target: "tui",
      dataDir,
      cwd,
      bundledPluginDirs: [bundledPkgDir],
    });
    expect(disabledResult.plan.uiExtensions).toEqual([]);
  });
});

function contractPlugin(
  id: string,
  contracts: unknown,
  harnessName = id,
): DiscoveredPlugin {
  return {
    pluginDir: `/plugins/${id}`,
    source: "test",
    manifest: parsePluginManifest({
      schemaVersion: 1,
      id,
      version: "1.0.0",
      agent: {
        name: harnessName,
        harnessName,
        version: "1.0.0",
        entrypoint: { program: "node", args: ["./worker.mjs"] },
        protocol: { id: `${id}/v1` },
      },
      contracts,
    }),
  };
}

describe("contract slot resolution", () => {
  const worker = "duya.harness.worker/v1";
  const coding = contractPlugin("builtin:duya-coding", {
    provides: [
      { kind: "harness", id: worker, harnessName: "duya-coding", priority: 100, trustTier: "in-process-trusted" },
      { kind: "harness", id: "duya.harness.review/v1", harnessName: "duya-coding", priority: 90, trustTier: "in-process-trusted" },
      { kind: "resource", id: "duya.memory.store/v1" },
    ],
    consumes: [{ slot: "worker", capability: worker, preferredPlugins: ["builtin:duya-coding"], optional: true }],
  }, "duya-coding");
  const alt = contractPlugin("fixture:alt-worker", {
    provides: [
      { kind: "harness", id: worker, harnessName: "alt-worker", priority: 200, trustTier: "in-process-trusted" },
    ],
  }, "alt-worker");

  function workerBinding(plugins: DiscoveredPlugin[], config?: Parameters<typeof resolveContractBindings>[0]["config"]) {
    const resolved = resolveContractBindings({ plugins, config });
    return { resolved, binding: resolved.bindings.find((entry) => entry.slot === "worker") };
  }

  it("keeps several contract ids on one harness and prefers the declared plugin over priority", () => {
    const { resolved, binding } = workerBinding([coding, alt]);
    expect(binding).toMatchObject({ providerPluginId: "builtin:duya-coding", harnessName: "duya-coding" });
    expect(resolved.harnessTemplates.map((entry) => entry.harnessName)).toEqual(["duya-coding", "alt-worker"]);
    expect(resolved.diagnostics).toEqual([]);
  });

  it("lets contractBindings override the preferred provider", () => {
    const { binding } = workerBinding([coding, alt], { contractBindings: { [worker]: "fixture:alt-worker" } });
    expect(binding).toMatchObject({ providerPluginId: "fixture:alt-worker", harnessName: "alt-worker" });
  });

  it("falls back when the binding is missing, disabled, or a different major version", () => {
    const missing = workerBinding([coding, alt], { contractBindings: { [worker]: "fixture:missing" } });
    expect(missing.resolved.diagnostics.map((entry) => entry.code)).toEqual(["CONTRACT_BINDING_MISSING"]);
    expect(missing.binding?.providerPluginId).toBe("builtin:duya-coding");

    const disabled = workerBinding([coding, alt], {
      disabled: ["fixture:alt-worker"],
      contractBindings: { [worker]: "fixture:alt-worker" },
    });
    expect(disabled.resolved.diagnostics.map((entry) => entry.code)).toEqual(["CONTRACT_BINDING_DISABLED"]);
    expect(disabled.binding?.providerPluginId).toBe("builtin:duya-coding");
    expect(disabled.resolved.harnessTemplates.map((entry) => entry.harnessName)).toEqual(["duya-coding"]);

    const mismatched = contractPlugin("fixture:alt-worker", {
      provides: [{ kind: "harness", id: "duya.harness.worker/v2", harnessName: "alt-worker", priority: 200, trustTier: "kernel-provider" }],
    }, "alt-worker");
    const version = workerBinding([coding, mismatched], { contractBindings: { [worker]: "fixture:alt-worker" } });
    expect(version.resolved.diagnostics.map((entry) => entry.code)).toEqual(["CONTRACT_BINDING_VERSION_MISMATCH"]);
    expect(version.binding?.providerPluginId).toBe("builtin:duya-coding");
    expect(version.resolved.harnessTemplates.map((entry) => entry.trustTier)).toEqual(["in-process-trusted", "kernel-provider"]);
  });

  it("rejects sandbox and iframe trust tiers without dropping the host binding", () => {
    const sandbox = contractPlugin("fixture:alt-worker", {
      provides: [{ kind: "harness", id: worker, harnessName: "alt-worker", priority: 200, trustTier: "sandbox-iframe" }],
    }, "alt-worker");
    const resolved = workerBinding([coding, sandbox], { contractBindings: { [worker]: "fixture:alt-worker" } });
    expect(resolved.resolved.diagnostics.map((entry) => entry.code)).toEqual(["HARNESS_TRUST_REJECTED"]);
    expect(resolved.binding?.providerPluginId).toBe("builtin:duya-coding");
    expect(resolved.resolved.harnessTemplates.map((entry) => entry.harnessName)).toEqual(["duya-coding"]);
    expect(formatContractDiagnostic(resolved.resolved.diagnostics[0]!)).toContain("\"code\":\"HARNESS_TRUST_REJECTED\"");
  });

  it("uses provider priority when no preferred plugin is eligible", () => {
    const consumer = contractPlugin("builtin:duya-coding", {
      provides: [{ kind: "harness", id: worker, harnessName: "duya-coding", priority: 10, trustTier: "in-process-trusted" }],
      consumes: [{ slot: "worker", capability: worker, preferredPlugins: ["fixture:missing"], optional: true }],
    }, "duya-coding");
    const { binding } = workerBinding([consumer, alt], { contractBindings: { [worker]: "fixture:gone" } });
    expect(binding).toMatchObject({ providerPluginId: "fixture:alt-worker", harnessName: "alt-worker" });
  });

  it("merges contractBindings and slotBindings without dropping earlier keys", () => {
    expect(mergePluginUserConfigs(
      {
        contractBindings: { [worker]: "builtin:duya-coding" },
        slotBindings: {
          "builtin:coordinator": { coding: "builtin:duya-coding", memory: "ext:dreaming" },
          "builtin:duya-coding": { worker: "builtin:duya-coding" },
        },
      },
      {
        contractBindings: { "duya.harness.review/v1": "fixture:alt-worker" },
        slotBindings: {
          "builtin:coordinator": { coding: "fixture:alt-worker" },
        },
      },
    )).toMatchObject({
      contractBindings: {
        [worker]: "builtin:duya-coding",
        "duya.harness.review/v1": "fixture:alt-worker",
      },
      slotBindings: {
        "builtin:coordinator": { coding: "fixture:alt-worker", memory: "ext:dreaming" },
        "builtin:duya-coding": { worker: "builtin:duya-coding" },
      },
    });
  });

  it("enforces major-version matching and additive minor-version compatibility", () => {
    const v1 = parseCapabilityId("duya.agent.coding/v1")!;
    const v1_1 = parseCapabilityId("duya.agent.coding/v1.1")!;
    const v1_2 = parseCapabilityId("duya.agent.coding/v1.2")!;
    const v2 = parseCapabilityId("duya.agent.coding/v2")!;

    expect(v1).toEqual({ raw: "duya.agent.coding/v1", name: "duya.agent.coding", major: 1, minor: 0 });
    expect(v1_2).toEqual({ raw: "duya.agent.coding/v1.2", name: "duya.agent.coding", major: 1, minor: 2 });
    expect(parseCapabilityId("invalid-no-version")).toBeNull();
    expect(parseCapabilityId("duya.agent.coding/v0")).toBeNull();
    expect(parseCapabilityId("duya.agent.coding/v1.2.3")).toBeNull();

    expect(isCapabilityCompatible(v1_2, v1)).toBe(true);
    expect(isCapabilityCompatible(v1_2, v1_1)).toBe(true);
    expect(isCapabilityCompatible(v1, v1_1)).toBe(false);
    expect(isCapabilityCompatible(v2, v1)).toBe(false);
    expect(isCapabilityCompatible(v1, v2)).toBe(false);

    const providerV12 = contractPlugin("ext:worker-v12", {
      provides: [{ kind: "harness", id: "duya.harness.worker/v1.2", harnessName: "worker-v12", priority: 100, trustTier: "in-process-trusted" }],
    }, "worker-v12");
    const consumerV11 = contractPlugin("ext:consumer", {
      consumes: [{ slot: "worker", capability: "duya.harness.worker/v1.1", optional: false }],
    }, "consumer");

    const resolved = resolveContractBindings({ plugins: [coding, providerV12, consumerV11] });
    const consumerSlot = resolved.plan.consumers["ext:consumer"]?.slots.worker;
    expect(consumerSlot).toMatchObject({
      capability: "duya.harness.worker/v1.1",
      resolvedCapability: "duya.harness.worker/v1.2",
      providerPluginId: "ext:worker-v12",
      harnessName: "worker-v12",
    });
    expect(resolved.diagnostics).toEqual([]);
  });

  it("supports independent consumer + slot bindings alongside global contractBindings", () => {
    const coord = contractPlugin("ext:coordinator", {
      provides: [{ kind: "harness", id: "duya.agent.coordinator/v1", harnessName: "coordinator", trustTier: "in-process-trusted" }],
      consumes: [{ slot: "coding", capability: worker, optional: false }],
    }, "coordinator");
    const alt2 = contractPlugin("fixture:worker-two", {
      provides: [{ kind: "harness", id: worker, harnessName: "worker-two", priority: 50, trustTier: "in-process-trusted" }],
    }, "worker-two");

    const resolved = resolveContractBindings({
      plugins: [coding, coord, alt, alt2],
      config: {
        contractBindings: { [worker]: "fixture:alt-worker" },
        slotBindings: {
          "ext:coordinator": { coding: "fixture:worker-two" },
        },
      },
    });

    expect(resolved.diagnostics).toEqual([]);
    expect(resolved.plan.consumers["builtin:duya-coding"]?.slots.worker).toMatchObject({
      providerPluginId: "fixture:alt-worker",
      source: "contract_binding",
    });
    expect(resolved.plan.consumers["ext:coordinator"]?.slots.coding).toMatchObject({
      providerPluginId: "fixture:worker-two",
      source: "slot_binding",
    });
  });

  it("blocks activation of plugins with missing required dependencies and propagates transitively", () => {
    const leaf = contractPlugin("ext:mid", {
      provides: [{ kind: "harness", id: "duya.mid/v1", harnessName: "mid", trustTier: "in-process-trusted" }],
      consumes: [{ slot: "missing", capability: "duya.missing/v1", optional: false }],
    }, "mid");
    const top = contractPlugin("ext:top", {
      provides: [{ kind: "harness", id: "duya.top/v1", harnessName: "top", trustTier: "in-process-trusted" }],
      consumes: [{ slot: "mid", capability: "duya.mid/v1", optional: false }],
    }, "top");

    const resolved = resolveContractBindings({
      plugins: [coding, top, leaf],
    });

    expect(resolved.plan.activePluginIds).toEqual(["builtin:duya-coding"]);
    expect(resolved.inactivePlugins).toEqual([
      expect.objectContaining({ pluginId: "ext:mid", reason: "required_contract_missing" }),
      expect.objectContaining({ pluginId: "ext:top", reason: "required_contract_missing" }),
    ]);
    expect(resolved.harnessTemplates.map((entry) => entry.harnessName)).toEqual(["duya-coding"]);
    expect(resolved.plan.consumers["ext:top"]).toBeUndefined();
    expect(resolved.diagnostics.filter((d) => d.code === "CONTRACT_REQUIRED_MISSING")).toHaveLength(2);
  });

  it("falls back to an active backup provider when an explicit target fails transitive dependencies", () => {
    const brokenMid = contractPlugin("ext:mid-broken", {
      provides: [{ kind: "harness", id: "duya.mid/v1", harnessName: "mid-broken", priority: 200, trustTier: "in-process-trusted" }],
      consumes: [{ slot: "dep", capability: "duya.missing/v1", optional: false }],
    }, "mid-broken");
    const healthyMid = contractPlugin("ext:mid-healthy", {
      provides: [{ kind: "harness", id: "duya.mid/v1", harnessName: "mid-healthy", priority: 100, trustTier: "in-process-trusted" }],
    }, "mid-healthy");
    const top = contractPlugin("ext:top", {
      provides: [{ kind: "harness", id: "duya.top/v1", harnessName: "top", trustTier: "in-process-trusted" }],
      consumes: [{ slot: "mid", capability: "duya.mid/v1", optional: false }],
    }, "top");

    const resolved = resolveContractBindings({
      plugins: [top, brokenMid, healthyMid],
      config: { slotBindings: { "ext:top": { mid: "ext:mid-broken" } } },
    });

    expect(resolved.plan.activePluginIds).toEqual(["ext:mid-healthy", "ext:top"]);
    expect(resolved.plan.consumers["ext:top"]?.slots.mid).toMatchObject({
      providerPluginId: "ext:mid-healthy",
      harnessName: "mid-healthy",
    });
    expect(resolved.diagnostics.map((d) => d.code)).toContain("CONTRACT_BINDING_INACTIVE");
    expect(resolved.harnessTemplates.map((h) => h.pluginId)).toEqual(["ext:mid-healthy", "ext:top"]);
  });

  it("detects and deactivates required dependency cycles while breaking optional cycles with a warning", () => {
    const a = contractPlugin("ext:a", {
      provides: [{ kind: "harness", id: "duya.a/v1", harnessName: "a", trustTier: "in-process-trusted" }],
      consumes: [{ slot: "b", capability: "duya.b/v1", optional: false }],
    }, "a");
    const b = contractPlugin("ext:b", {
      provides: [{ kind: "harness", id: "duya.b/v1", harnessName: "b", trustTier: "in-process-trusted" }],
      consumes: [{ slot: "a", capability: "duya.a/v1", optional: false }],
    }, "b");
    const dependent = contractPlugin("ext:c", {
      provides: [{ kind: "harness", id: "duya.c/v1", harnessName: "c", trustTier: "in-process-trusted" }],
      consumes: [{ slot: "a", capability: "duya.a/v1", optional: false }],
    }, "c");

    const hardCycle = resolveContractBindings({ plugins: [a, b, dependent] });
    expect(hardCycle.plan.activePluginIds).toEqual([]);
    expect(hardCycle.inactivePlugins).toEqual([
      expect.objectContaining({ pluginId: "ext:a", reason: "dependency_cycle" }),
      expect.objectContaining({ pluginId: "ext:b", reason: "dependency_cycle" }),
      expect.objectContaining({ pluginId: "ext:c", reason: "required_contract_missing" }),
    ]);
    expect(hardCycle.diagnostics.some((d) => d.code === "CONTRACT_DEPENDENCY_CYCLE" && d.level === "error")).toBe(true);

    const optB = contractPlugin("ext:b", {
      provides: [{ kind: "harness", id: "duya.b/v1", harnessName: "b", trustTier: "in-process-trusted" }],
      consumes: [{ slot: "a", capability: "duya.a/v1", optional: true }],
    }, "b");
    const softCycle = resolveContractBindings({ plugins: [a, optB] });
    expect(softCycle.plan.activePluginIds).toEqual(["ext:a", "ext:b"]);
    expect(softCycle.plan.consumers["ext:a"]?.slots.b?.providerPluginId).toBe("ext:b");
    expect(softCycle.plan.consumers["ext:b"]?.slots.a).toBeUndefined();
    expect(softCycle.diagnostics.some((d) => d.code === "CONTRACT_DEPENDENCY_CYCLE" && d.level === "warn")).toBe(true);

    // Purely optional peer-delegation cycles (e.g. Coding <-> Coordinator) keep both slots bound.
    const peerA = contractPlugin("ext:peer-a", {
      provides: [{ kind: "harness", id: "duya.a/v1", harnessName: "peer-a", trustTier: "in-process-trusted" }],
      consumes: [{ slot: "b", capability: "duya.b/v1", optional: true }],
    }, "peer-a");
    const peerB = contractPlugin("ext:peer-b", {
      provides: [{ kind: "harness", id: "duya.b/v1", harnessName: "peer-b", trustTier: "in-process-trusted" }],
      consumes: [{ slot: "a", capability: "duya.a/v1", optional: true }],
    }, "peer-b");
    const peerMutual = resolveContractBindings({ plugins: [peerA, peerB] });
    expect(peerMutual.plan.activePluginIds).toEqual(["ext:peer-a", "ext:peer-b"]);
    expect(peerMutual.plan.consumers["ext:peer-a"]?.slots.b?.providerPluginId).toBe("ext:peer-b");
    expect(peerMutual.plan.consumers["ext:peer-b"]?.slots.a?.providerPluginId).toBe("ext:peer-a");
    expect(peerMutual.diagnostics).toEqual([]);
  });

  it("resolves non-harness resource contracts alongside harness slots and derives attenuated grants", () => {
    const dreaming: DiscoveredPlugin = {
      pluginDir: "/plugins/dreaming",
      source: "test",
      manifest: parsePluginManifest({
        schemaVersion: 1,
        id: "ext:dreaming",
        version: "1.0.0",
        contracts: {
          provides: [{
            kind: "resource",
            id: "duya.memory.read/v1",
            resource: "/ext/memory/dreaming",
            actions: ["query", "list", "delete"],
            priority: 100,
          }],
        },
      }),
    };
    const coordinator: DiscoveredPlugin = {
      pluginDir: "/plugins/coordinator",
      source: "test",
      manifest: parsePluginManifest({
        schemaVersion: 1,
        id: "ext:coordinator",
        version: "1.0.0",
        agent: {
          name: "coordinator",
          harnessName: "duya-coordinator",
          version: "1.0.0",
          trustTier: "in-process-trusted",
          entrypoint: { program: "node", args: ["./coord.mjs"] },
          protocol: { id: "duya.coordinator/v1" },
        },
        contracts: {
          consumes: [
            {
              slot: "coding",
              capability: worker,
              optional: false,
              authority: { readOnlyWorkspace: true, maxSpawnDepth: 2 },
            },
            {
              slot: "memory",
              capability: "duya.memory.read/v1",
              optional: true,
              authority: { allowedActions: ["query", "list"] },
            },
          ],
        },
      }),
    };

    const resolvedA = resolveContractBindings({ plugins: [coding, dreaming, coordinator] });
    const resolvedB = resolveContractBindings({ plugins: [coordinator, dreaming, coding] });

    // Deterministic versioned Binding Plan regardless of discovery order.
    expect(resolvedA.plan.schemaVersion).toBe(CONTRACT_BINDING_PLAN_SCHEMA_VERSION);
    expect(resolvedA.plan.digest).toBe(resolvedB.plan.digest);
    expect(parseContractBindingPlan(resolvedA.plan)).toEqual(resolvedA.plan);

    // Dreaming is active and bound, but never registered as a spawnable harness.
    // Bundled plugins are templates on the same footing as external ones, so
    // duya-coding appears here too rather than being excluded by privilege.
    expect(resolvedA.harnessTemplates.map((h) => h.harnessName))
      .toEqual(["duya-coding", "duya-coordinator"]);
    expect(resolvedA.harnessTemplates.map((h) => h.harnessName)).not.toContain("duya-dreaming");

    const env = buildHarnessContractEnv(resolvedA.plan, "ext:coordinator");
    expect(env[HARNESS_CONTRACT_BINDINGS_ENV]).toBeDefined();
    const parsedEnv = readConsumerBindingPlanFromEnv(env);
    expect(parsedEnv).toEqual(parseConsumerBindingPlan(resolvedA.plan.consumers["ext:coordinator"]));
    expect(parsedEnv?.slots.coding).toMatchObject({
      kind: "harness",
      harnessName: "duya-coding",
      authority: { readOnlyWorkspace: true, maxSpawnDepth: 2 },
    });
    expect(parsedEnv?.slots.memory).toMatchObject({
      kind: "resource",
      resource: "/ext/memory/dreaming",
      actions: ["query", "list", "delete"],
      authority: { allowedActions: ["query", "list"] },
    });

    const grants = buildContractSlotGrants(resolvedA.plan, "ext:coordinator");
    expect(grants).toEqual([
      expect.objectContaining({
        resource_pattern: "/actors",
        actions: ["spawn"],
        constraints: expect.objectContaining({ allowed_harnesses: ["duya-coding"] }),
      }),
    ]);
    expect(buildContractSlotGrants(resolvedA.plan, "ext:coordinator", { serviceGrantPolicy: "ask" })).toEqual([
      expect.objectContaining({ resource_pattern: "/actors", actions: ["spawn"] }),
      expect.objectContaining({
        resource_pattern: "/ext/memory/dreaming",
        actions: ["query", "list"],
        policy: "ask",
      }),
    ]);
  });

  it("injects contract bindings uniformly into all active harnesses and skips inactive ones", () => {
    const dir = makeTempDir("duya-harness-inject-");
    const workerDir = join(dir, "alt-worker");
    const coordDir = join(dir, "coordinator");
    const brokenDir = join(dir, "broken");
    mkdirSync(workerDir, { recursive: true });
    mkdirSync(coordDir, { recursive: true });
    mkdirSync(brokenDir, { recursive: true });
    writeFileSync(join(workerDir, "worker.mjs"), "export {};\n");
    writeFileSync(join(coordDir, "coord.mjs"), "export {};\n");
    writeFileSync(join(brokenDir, "broken.mjs"), "export {};\n");

    const plugins: DiscoveredPlugin[] = [
      {
        pluginDir: workerDir,
        source: "user",
        manifest: parsePluginManifest({
          schemaVersion: 1,
          id: "ext:alt-worker",
          version: "1.0.0",
          agent: {
            name: "alt-worker",
            harnessName: "alt-worker",
            version: "1.0.0",
            entrypoint: { program: "node", args: ["./worker.mjs"] },
            protocol: { id: "ext.alt-worker/v1" },
          },
          contracts: {
            provides: [{ kind: "harness", id: worker, harnessName: "alt-worker", trustTier: "in-process-trusted" }],
          },
        }),
      },
      {
        pluginDir: coordDir,
        source: "user",
        manifest: parsePluginManifest({
          schemaVersion: 1,
          id: "ext:coordinator",
          version: "1.0.0",
          agent: {
            name: "coordinator",
            harnessName: "coordinator",
            version: "1.0.0",
            trustTier: "in-process-trusted",
            entrypoint: { program: "node", args: ["./coord.mjs"] },
            protocol: { id: "ext.coordinator/v1" },
          },
          contracts: {
            consumes: [{ slot: "worker", capability: worker, optional: false }],
          },
        }),
      },
      {
        pluginDir: brokenDir,
        source: "user",
        manifest: parsePluginManifest({
          schemaVersion: 1,
          id: "ext:broken",
          version: "1.0.0",
          agent: {
            name: "broken",
            harnessName: "broken",
            version: "1.0.0",
            trustTier: "in-process-trusted",
            entrypoint: { program: "node", args: ["./broken.mjs"] },
            protocol: { id: "ext.broken/v1" },
          },
          contracts: {
            consumes: [{ slot: "missing", capability: "duya.nonexistent/v1", optional: false }],
          },
        }),
      },
    ];

    const resolution = resolveContractBindings({
      plugins,
      resolveEntryPath: resolvePluginEntryPath,
    });
    const harnesses = resolveActiveHarnessRegistrations({ plugins, resolution });
    expect(harnesses.map((entry) => entry.name)).toEqual(["alt-worker", "coordinator"]);
    const coordHarness = harnesses.find((entry) => entry.name === "coordinator")!;
    const injectedPlan = readConsumerBindingPlanFromEnv(coordHarness.spec.env);
    expect(injectedPlan?.slots.worker?.harnessName).toBe("alt-worker");
  });
});
