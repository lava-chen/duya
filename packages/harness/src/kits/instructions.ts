import type { HarnessExtension, VirtualFsClient } from "../extensions/types.js";
import type { CommonControlState } from "../protocol.js";

export const DEFAULT_INSTRUCTION_PATHS = [
  "/workspace/AGENTS.md",
  "/workspace/.duya/AGENTS.md",
] as const;

/**
 * Loads `AGENTS.md` instruction files strictly through Kernel `ctx.fs`.
 * Missing or inaccessible paths are ignored so agents start cleanly in any sandbox.
 */
export async function loadInstructions(
  fs: VirtualFsClient,
  paths: ReadonlyArray<string> = DEFAULT_INSTRUCTION_PATHS,
): Promise<string[]> {
  const sections: string[] = [];
  for (const filePath of paths) {
    try {
      const content = await fs.readText(filePath);
      if (content && content.trim().length > 0) {
        sections.push(`<!-- instructions: ${filePath} -->\n${content.trim()}`);
      }
    } catch {
      // Best-effort: skip unreadable or unmounted instruction files.
    }
  }
  return sections;
}

/**
 * Injects loaded `AGENTS.md` instructions into the `pinnedPrefix` context slot
 * so prompt caching stays intact across turns.
 */
export function createInstructionsExtension<
  TControl extends CommonControlState = CommonControlState,
>(instructions: ReadonlyArray<string>): HarnessExtension<TControl> {
  const pinnedPrefix = instructions.filter((s) => s.trim().length > 0);
  return {
    name: "instructions",
    async contextSlots() {
      return pinnedPrefix.length > 0 ? { pinnedPrefix } : {};
    },
  };
}
