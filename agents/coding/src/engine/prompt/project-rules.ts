import { posix } from "node:path";
import type { VirtualFsClient } from "@duya-ai/harness-sdk";
import type { CodingProjectRuleSnapshot } from "./types.js";

export const DEFAULT_PROJECT_RULE_PATHS = [
  "/workspace/DUYA.md",
  "/workspace/AGENTS.md",
  "/workspace/.duya/AGENTS.md",
  "/workspace/CLAUDE.md",
] as const;

/**
 * Resolve rules only for the initial working directory's workspace ancestry.
 * Parent rules come first so a closer directory can refine them.
 */
export function projectRulePathsForWorkspace(cwd: string, roots: ReadonlyArray<string>): string[] {
  if (!posix.isAbsolute(cwd)) return [];
  const normalize = (value: string) => posix.normalize(value).replace(/\/$/, "") || "/";
  const current = normalize(cwd);
  const outer = roots.filter(posix.isAbsolute).map(normalize)
    .filter((root) => root === current || root === "/" || current.startsWith(`${root}/`))
    .sort((a, b) => a.length - b.length)[0] ?? current;
  const directories = [current];
  while (directories.at(-1) !== outer) directories.push(posix.dirname(directories.at(-1)!));
  return directories.reverse().flatMap((dir) =>
    ["DUYA.md", "CLAUDE.md", "AGENTS.md", ".duya/AGENTS.md"].map((name) => posix.join(dir, name)));
}

/**
 * Loads scoped project rule files once at session initialization via Kernel `ctx.fs`.
 * Missing or unreadable paths are ignored so agents start cleanly in any sandbox.
 */
export async function loadProjectRuleSnapshots(
  fs: VirtualFsClient,
  paths: ReadonlyArray<string> = DEFAULT_PROJECT_RULE_PATHS,
): Promise<CodingProjectRuleSnapshot[]> {
  const snapshots: CodingProjectRuleSnapshot[] = [];
  for (const filePath of paths) {
    try {
      const content = await fs.readText(filePath);
      if (content && content.trim().length > 0) {
        snapshots.push({
          path: filePath,
          content: content.trim(),
        });
      }
    } catch {
      // Best-effort: skip missing or unmounted project rule files.
    }
  }
  return snapshots;
}

/**
 * Renders L3 project rule snapshots.
 * Returns an empty string when no rules are present.
 */
export function renderCodingProjectRules(
  rules: ReadonlyArray<CodingProjectRuleSnapshot>,
): string {
  const blocks: string[] = [];
  for (const rule of rules) {
    const content = rule.content.trim();
    if (content.length === 0) continue;
    blocks.push(
      [
        `The following project instructions were loaded from \`${rule.path}\`. These instructions apply only to the directory they describe. More specific subdirectory rules refine parent rules there; user instructions in the conversation take precedence if they conflict.`,
        `<project_instructions path="${rule.path}">\n${content}\n</project_instructions>`,
      ].join("\n\n"),
    );
  }
  return blocks.join("\n\n");
}
