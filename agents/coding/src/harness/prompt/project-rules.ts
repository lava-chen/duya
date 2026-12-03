import type { VirtualFsClient } from "@duya/harness";
import type { CodingProjectRuleSnapshot } from "./types.js";

export const DEFAULT_PROJECT_RULE_PATHS = [
  "/workspace/DUYA.md",
  "/workspace/AGENTS.md",
  "/workspace/.duya/AGENTS.md",
  "/workspace/CLAUDE.md",
] as const;

/**
 * Loads root project rule files once at session initialization via Kernel `ctx.fs`.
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
        `The following project instructions were loaded from \`${rule.path}\`. User instructions in the conversation take precedence if they conflict.`,
        `<project_instructions path="${rule.path}">\n${content}\n</project_instructions>`,
      ].join("\n\n"),
    );
  }
  return blocks.join("\n\n");
}
