import { describe, expect, it } from "vitest";
import type { VirtualFsClient } from "../extensions/types.js";
import { createInstructionsExtension, loadInstructions } from "./instructions.js";
import { createSkillsExtension, loadSkills } from "./skills.js";

describe("kits/instructions & kits/skills (sandbox ctx.fs loaders)", () => {
  it("loads AGENTS.md instructions via VirtualFsClient and tolerates missing paths", async () => {
    const files: Record<string, string> = {
      "/workspace/AGENTS.md": "Always run targeted tests.",
    };
    const fs = {
      async readText(p: string) {
        return files[p] ?? null;
      },
    } as unknown as VirtualFsClient;

    const loaded = await loadInstructions(fs);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toContain("Always run targeted tests.");

    const ext = createInstructionsExtension(loaded);
    const patch = await ext.contextSlots!({
      state: { protocol: "test", schemaVersion: 1, phase: "idle", pendingTrap: null },
      entries: [],
      mounts: [],
    });
    expect(patch.pinnedPrefix).toEqual(loaded);
  });

  it("discovers SKILL.md via VirtualFsClient.readdir and injects pinned summary", async () => {
    const dirs: Record<string, Array<{ name: string; kind: "dir" | "file"; size: number | null }>> = {
      "/agent/skills": [{ name: "refactor", kind: "dir", size: null }],
    };
    const files: Record<string, string> = {
      "/agent/skills/refactor/SKILL.md": [
        "---",
        "name: safe-refactor",
        'description: "Keep diffs minimal"',
        "---",
        "# Safe Refactor",
      ].join("\n"),
    };

    const fs = {
      async readdir(p: string) {
        return dirs[p] ?? [];
      },
      async readText(p: string) {
        return files[p] ?? null;
      },
    } as unknown as VirtualFsClient;

    const skills = await loadSkills(fs);
    expect(skills).toHaveLength(1);
    expect(skills[0]?.name).toBe("safe-refactor");
    expect(skills[0]?.description).toBe("Keep diffs minimal");

    const ext = createSkillsExtension(skills);
    const patch = await ext.contextSlots!({
      state: { protocol: "test", schemaVersion: 1, phase: "idle", pendingTrap: null },
      entries: [],
      mounts: [],
    });
    expect(patch.pinnedPrefix?.[0]).toContain("safe-refactor");
    expect(patch.pinnedPrefix?.[0]).toContain("/agent/skills/refactor/SKILL.md");
  });
});
