import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  parsePluginManifest,
  parsePluginUserConfig,
  resolveClientActivationPlan,
} from "./index.js";
import {
  buildClientActivationPlanFromDisk,
  computeFileIntegrity,
  loadTrustedModule,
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
});
