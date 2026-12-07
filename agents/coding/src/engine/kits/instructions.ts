import type { VirtualFsClient } from "@duya-ai/harness-sdk";
import type { VisibleWorkspace } from "@duya-ai/protocol";
import type { HarnessExtension } from "../extensions/types.js";
import type { CommonControlState } from "../../protocol.js";

const instructionFiles = ["AGENTS.md", ".duya/AGENTS.md"] as const;

export const DEFAULT_INSTRUCTION_PATHS = instructionFiles.map((file) => `/workspace/${file}`);

/**
 * Loads `AGENTS.md` instruction files strictly through Kernel `ctx.fs`.
 * Missing or inaccessible paths are ignored so agents start cleanly in any sandbox.
 */
export async function loadInstructions(
  fs: VirtualFsClient,
  pathsOrWorkspace: ReadonlyArray<string> | VisibleWorkspace = DEFAULT_INSTRUCTION_PATHS,
): Promise<string[]> {
  const paths = "roots" in pathsOrWorkspace
    ? [...new Set([pathsOrWorkspace.cwd, ...pathsOrWorkspace.roots.map(({ path }) => path)])]
      .flatMap((root) => instructionFiles.map((file) => `${root.replace(/\/$/, "")}/${file}`))
    : pathsOrWorkspace;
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
