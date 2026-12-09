import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createInitialProjection } from "@duya/agent-coding/presentation";
import { timelineBlocks } from "../rendering/styled-timeline.js";
import { activateTui } from "./activation.js";
import { loadTuiExtensionsFromPlan, loadTuiPluginsFromDisk } from "./plugin-loader.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("TUI on-disk plugin loading end-to-end", () => {
  it("loads trusted ESM markdown extension & declarative theme from disk and applies them in timelineBlocks", async () => {
    const root = makeTempDir("duya-tui-plugin-e2e-");
    const dataDir = join(root, "data");
    const cwd = join(root, "project");
    const pluginDir = join(cwd, ".duya", "plugins", "custom-md");
    mkdirSync(pluginDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    writeFileSync(
      join(pluginDir, "theme.json"),
      JSON.stringify({ accent: "\x1b[35m", heading: 213 }),
    );
    writeFileSync(
      join(pluginDir, "tui.mjs"),
      `export default {
  name: "disk.custom-md",
  order: 5,
  register(api) {
    api.registerMarkdownRenderer?.({
      id: "ext.disk-md",
      priority: 100,
      render: (source) => [{ spans: [{ text: "FROM_DISK_PLUGIN:" + source }] }],
    });
  },
};
`,
    );
    writeFileSync(
      join(pluginDir, "duya-plugin.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "acme.custom-md",
        version: "1.0.0",
        contributes: {
          themes: [{ id: "magenta-theme", tokens: "./theme.json" }],
          tui: { entry: "./tui.mjs", trustTier: "in-process-trusted" },
        },
      }),
    );
    writeFileSync(join(dataDir, "plugins.json"), JSON.stringify({ trusted: [`acme.custom-md@${pluginDir}`] }));
    writeFileSync(
      join(cwd, ".duya", "plugins.json"),
      JSON.stringify({
        bindings: {
          markdown: "ext.disk-md",
          theme: "magenta-theme",
        },
      }),
    );

    const loaded = await loadTuiPluginsFromDisk({ dataDir, cwd });
    expect(loaded.diagnostics).toEqual([]);
    expect(loaded.plan.bindings?.markdown).toBe("ext.disk-md");

    const activated = activateTui({
      plan: loaded.plan,
      extraExtensions: loaded.extensions,
      capabilities: { images: null, hyperlinks: false },
    });

    expect(activated.registry.getThemeOverrides().accent).toBe("\x1b[35m");
    const markdown = activated.registry.resolveMarkdownService({
      bindingId: activated.markdownBinding,
    });
    expect(markdown.id).toBe("ext.disk-md");

    const snap = createInitialProjection("actor_1", "duya.chat/v1", "ACTIVE", [
      "duya.conversation/v1",
    ]);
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
          content: [{ type: "text", text: "hi from disk" }],
          stopReason: "end_turn",
        },
        created_at_ms: 100,
      },
    ];

    const blocks = timelineBlocks(snap, "dark", false, markdown, 0, {}, activated.registry, 80);
    const rendered = blocks
      .flatMap((b) => b.render(80))
      .map((line) => line.spans.map((s) => s.text).join(""))
      .join("\n");
    expect(rendered).toContain("FROM_DISK_PLUGIN:hi from disk");
  });

  it("blocks untrusted plugins and isolates tampered integrity errors cleanly", async () => {
    const root = makeTempDir("duya-tui-plugin-guard-");
    const dataDir = join(root, "data");
    const pluginDir = join(dataDir, "plugins", "untrusted");
    mkdirSync(pluginDir, { recursive: true });

    const entryPath = join(pluginDir, "tui.mjs");
    writeFileSync(
      entryPath,
      `export default { name: "untrusted", register() { throw new Error("should not run"); } };\n`,
    );
    writeFileSync(
      join(pluginDir, "duya-plugin.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "acme.untrusted",
        version: "1.0.0",
        contributes: {
          tui: { entry: "./tui.mjs", trustTier: "in-process-trusted" },
        },
      }),
    );

    const untrusted = await loadTuiPluginsFromDisk({ dataDir });
    expect(untrusted.extensions).toEqual([]);
    expect(untrusted.diagnostics.some((d) => d.includes("acme.untrusted"))).toBe(true);

    const tampered = await loadTuiExtensionsFromPlan({
      target: "tui",
      uiExtensions: [
        {
          pluginId: "acme.untrusted",
          version: "1.0.0",
          trustTier: "in-process-trusted",
          entry: entryPath,
          integrity: "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        },
      ],
    });
    expect(tampered.extensions).toEqual([]);
    expect(tampered.diagnostics[0]).toMatch(/integrity mismatch/i);
  });

  it("loads bundled plugins from generic bundledPluginDirs and respects user disabled config", async () => {
    const root = makeTempDir("duya-tui-bundled-");
    const bundledDir = join(root, "bundled", "demo-agent");
    const dataDir = join(root, "data");
    mkdirSync(bundledDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    writeFileSync(
      join(bundledDir, "tui.mjs"),
      `export default {
  name: "bundled.demo",
  order: 50,
  register(api) {
    api.registerProtocolTraits?.("demo.proto/v1", ["duya.conversation/v1"]);
    api.registerRenderer({
      id: "bundled.demo.tool",
      tier: "protocol",
      protocol: "demo.proto/v1",
      renderToolCall: (name) => [{ id: "tc", key: name, render: () => [{ spans: [{ text: "BUNDLED_TOOL:" + name }] }] }],
    });
  },
};
`,
    );
    writeFileSync(
      join(bundledDir, "duya-plugin.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "demo.agent",
        version: "1.0.0",
        contributes: {
          tui: { entry: "./tui.mjs", trustTier: "in-process-trusted" },
        },
      }),
    );

    const loaded = await loadTuiPluginsFromDisk({
      dataDir,
      bundledPluginDirs: [bundledDir],
    });
    expect(loaded.diagnostics).toEqual([]);
    expect(loaded.extensions).toHaveLength(1);

    const activated = activateTui({
      plan: loaded.plan,
      extraExtensions: loaded.extensions,
      capabilities: { images: null, hyperlinks: false },
    });
    expect(activated.registry.resolveTraits("demo.proto/v1", [])).toEqual(["duya.conversation/v1"]);

    // When disabled by the user, the bundled plugin is skipped and traits resolve to [].
    writeFileSync(join(dataDir, "plugins.json"), JSON.stringify({ disabled: ["demo.agent"] }));
    const disabled = await loadTuiPluginsFromDisk({
      dataDir,
      bundledPluginDirs: [bundledDir],
    });
    expect(disabled.extensions).toEqual([]);
    const degraded = activateTui({
      plan: disabled.plan,
      extraExtensions: disabled.extensions,
      capabilities: { images: null, hyperlinks: false },
    });
    expect(degraded.registry.resolveTraits("demo.proto/v1", [])).toEqual([]);
  });
});
