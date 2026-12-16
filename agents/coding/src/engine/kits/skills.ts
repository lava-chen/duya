import type { VirtualFsClient } from "@duya-ai/harness-sdk";
import type { HarnessExtension } from "../extensions/types.js";
import type { CommonControlState } from "../../protocol.js";

export const DEFAULT_SKILLS_DIRS = [
  "/agent/skills",
  "/workspace/.duya/skills",
  "/workspace/.agents/skills",
] as const;

/** Host settings affect discoverability and loading, not Kernel file grants. */
export const SKILL_PREFERENCES_MOUNT = "/agent/skill-preferences";

export async function loadDisabledSkillPaths(fs: Pick<VirtualFsClient, "readText">): Promise<Set<string>> {
  const paths = new Set<string>();
  const raw = await fs.readText(`${SKILL_PREFERENCES_MOUNT}/disabled.json`).catch(() => undefined);
  if (!raw) return paths;
  try {
    const entries: unknown = JSON.parse(raw);
    if (Array.isArray(entries) && entries.length <= 256) for (const id of entries) {
      if (typeof id !== "string") continue;
      const match = /^(personal|[a-z0-9-]+\.[a-z0-9-]+)\/([\p{L}\p{N}_][\p{L}\p{N}_. -]{0,127})$/u.exec(id);
      if (!match) continue;
      const base = match[1] === "personal" ? "/agent/personal-skills" : `/agent/marketplace/${match[1]}/skills`;
      paths.add(`${base}/${match[2]}/SKILL.md`);
    }
  } catch { /* Ignore malformed local preferences. */ }
  return paths;
}

export interface SkillSummary {
  name: string;
  description: string;
  path: string;
  content: string;
}

function parseSkillFrontmatter(
  fallbackName: string,
  raw: string,
): { name: string; description: string } {
  const trimmed = raw.trim();
  if (trimmed.startsWith("---")) {
    const endIdx = trimmed.indexOf("\n---", 3);
    if (endIdx !== -1) {
      const fm = trimmed.slice(3, endIdx);
      let name = fallbackName;
      let description = "";
      for (const line of fm.split("\n")) {
        const colon = line.indexOf(":");
        if (colon <= 0) continue;
        const key = line.slice(0, colon).trim();
        const val = line.slice(colon + 1).trim().replace(/^["']|["']$/g, "");
        if (key === "name" && val) name = val;
        if (key === "description" && val) description = val;
      }
      return { name, description };
    }
  }

  const firstLine = trimmed
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !l.startsWith("#"));
  return {
    name: fallbackName,
    description: firstLine ?? "",
  };
}

/**
 * Discovers `SKILL.md` assets strictly via Kernel `ctx.fs` (`readdir` + `readText`).
 * Missing or unmounted skill directories are ignored safely.
 */
export async function loadSkills(
  fs: VirtualFsClient,
  dirs: ReadonlyArray<string> = DEFAULT_SKILLS_DIRS,
  excluded: ReadonlySet<string> = new Set(),
): Promise<SkillSummary[]> {
  const dirListings = await Promise.all(
    dirs.map(async (dir) => {
      const baseDir = dir.replace(/\/+$/, "");
      try {
        const entries = await fs.readdir(baseDir);
        return { baseDir, entries };
      } catch {
        return { baseDir, entries: [] };
      }
    }),
  );

  const candidates: Array<{ name: string; skillPath: string }> = [];
  for (const { baseDir, entries } of dirListings) {
    for (const entry of entries) {
      if (entry.kind !== "dir") continue;
      const skillPath = `${baseDir}/${entry.name}/SKILL.md`;
      if (excluded.has(skillPath)) continue;
      candidates.push({ name: entry.name, skillPath });
    }
  }

  const contents = await Promise.all(
    candidates.map(({ skillPath }) => fs.readText(skillPath).catch(() => undefined)),
  );

  const seen = new Set<string>();
  const skills: SkillSummary[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const content = contents[i];
    if (!content || !content.trim()) continue;
    const { name: fallbackName, skillPath } = candidates[i]!;
    const meta = parseSkillFrontmatter(fallbackName, content);
    if (seen.has(meta.name)) continue;
    seen.add(meta.name);
    skills.push({
      name: meta.name,
      description: meta.description,
      path: skillPath,
      content,
    });
  }

  return skills;
}

/**
 * Injects discovered skill summaries into the `pinnedPrefix` context slot.
 */
export function createSkillsExtension<
  TControl extends CommonControlState = CommonControlState,
>(skills: ReadonlyArray<SkillSummary>): HarnessExtension<TControl> {
  const lines = skills.map((s) =>
    s.description
      ? `- ${s.name} (${s.path}): ${s.description}`
      : `- ${s.name} (${s.path})`,
  );
  const block =
    lines.length > 0 ? `<available_skills>\n${lines.join("\n")}\n</available_skills>` : "";

  return {
    name: "skills",
    async contextSlots() {
      return block ? { pinnedPrefix: [block] } : {};
    },
  };
}
