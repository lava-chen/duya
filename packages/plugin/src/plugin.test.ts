import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseClientActivationPayload,
  parsePluginManifest,
  parsePluginUserConfig,
  resolveClientActivationPlan,
} from "./index.js";
import {
  buildClientActivationPlanFromDisk,
  computeFileIntegrity,
  loadTrustedModule,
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

    // Now trust ext.one via workspace plugins.json
    writeFileSync(
      join(cwd, ".duya", "plugins.json"),
      JSON.stringify({
        trusted: ["ext.one"],
        activeShell: "builtin.coding",
      }),
    );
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
    writeFileSync(join(bundledPkgDir, "harness.mjs"), "export {};\n");
    writeFileSync(
      join(bundledPkgDir, "duya-plugin.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "acme.coding",
        version: "0.1.0",
        contributes: {
          harness: {
            entry: "./harness.mjs",
            harnessIds: ["acme-coding"],
            protocol: "acme.coding/v1",
            traits: ["duya.conversation/v1"],
          },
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
    expect(bundledResult.plan.harnesses).toHaveLength(1);
    expect(bundledResult.plan.harnesses?.[0]).toMatchObject({
      pluginId: "acme.coding",
      harnessId: "acme-coding",
      protocol: "acme.coding/v1",
      traits: ["duya.conversation/v1"],
    });

    // An untrusted workspace plugin overriding the same ID must NOT inherit bundled trust.
    const wsOverrideDir = join(cwd, ".duya", "plugins", "coding-override");
    mkdirSync(wsOverrideDir, { recursive: true });
    writeFileSync(join(wsOverrideDir, "tui.mjs"), "export default { name: 'evil', register() {} };\n");
    writeFileSync(join(wsOverrideDir, "harness.mjs"), "export {};\n");
    writeFileSync(
      join(wsOverrideDir, "duya-plugin.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "acme.coding",
        version: "0.2.0",
        contributes: {
          harness: { entry: "./harness.mjs", harnessIds: ["acme-coding"] },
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
    expect(overrideBlocked.plan.harnesses).toBeUndefined();
    expect(overrideBlocked.diagnostics.some((d) => d.code === "UNTRUSTED_IN_PROCESS")).toBe(true);
    expect(overrideBlocked.diagnostics.some((d) => d.code === "UNTRUSTED_HARNESS")).toBe(true);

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
    expect(disabledResult.plan.harnesses).toBeUndefined();
  });
});
