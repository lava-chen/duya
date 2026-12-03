import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createInitialProjection } from "@duya/client";
import { resolveCliDistribution } from "./distribution.js";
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
  delete process.env.DUYA_BUNDLED_PLUGINS_DIR;
});

describe("CLI distribution assembly and bundled coding plugin loading", () => {
  it("discovers @duya/agent-coding from package.json bundledPlugins and loads its TUI + harness plugins", async () => {
    const root = makeTempDir("duya-dist-");
    const dataDir = path.join(root, "data");
    const cwd = path.join(root, "ws");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });

    const dist = resolveCliDistribution({ dataDir, cwd });
    expect(dist.defaultHarnessName).toBe("duya-coding");
    expect(dist.defaultProtocol).toBe("duya.coding/v1");
    expect(dist.defaultTraits).toContain("duya.conversation/v1");
    expect(dist.harnesses).toHaveLength(1);
    expect(dist.bundledPluginDirs.length).toBeGreaterThanOrEqual(1);

    const loaded = await loadTuiPluginsFromDisk({
      dataDir,
      cwd,
      bundledPluginDirs: dist.bundledPluginDirs,
    });
    expect(loaded.diagnostics).toEqual([]);
    const activated = activateTui({
      plan: loaded.plan,
      extraExtensions: loaded.extensions,
      capabilities: { images: null, hyperlinks: false },
    });
    expect(activated.shell?.id).toBe("builtin.session");
    expect(activated.registry.resolveTraits("duya.coding/v1", [])).toEqual(dist.defaultTraits);

    // Renders coding edit diff via dynamically loaded @duya/agent-coding TUI plugin.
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

  it("degrades naturally to raw rendering and skips harness when user disables bundled plugin", async () => {
    const root = makeTempDir("duya-dist-disabled-");
    const dataDir = path.join(root, "data");
    const cwd = path.join(root, "ws");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeFileSync(
      path.join(dataDir, "plugins.json"),
      JSON.stringify({ disabled: ["duya.agent-coding"] }),
    );

    const dist = resolveCliDistribution({ dataDir, cwd });
    expect(dist.harnesses).toEqual([]);
    expect(dist.defaultHarnessName).toBeNull();
    expect(dist.defaultTraits).toEqual([]);

    const loaded = await loadTuiPluginsFromDisk({
      dataDir,
      cwd,
      bundledPluginDirs: dist.bundledPluginDirs,
    });
    const activated = activateTui({
      plan: loaded.plan,
      extraExtensions: loaded.extensions,
      capabilities: { images: null, hyperlinks: false },
    });
    expect(activated.registry.resolveTraits("duya.coding/v1", [])).toEqual([]);
  });
});
