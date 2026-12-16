import type { ToolDefinition } from "../shared.js";
import { createBashStatusTool, createBashStopTool, createBashTool, createBashWaitTool } from "./bash.js";
import { createProcessTool } from "./shell.js";
import { createDeliverFileTool } from "./deliver-file.js";
import { createEditTool } from "./edit.js";
import { createGitReviewTools } from "./git-review.js";
import { createGlobTool } from "./glob.js";
import { createGrepTool } from "./grep.js";
import { createReadTool } from "./read.js";
import { createViewImageTool } from "./view-image.js";
import { createWriteTool } from "./write.js";

export interface CodingToolsOptions {
  defaultCwd?: string;
  /** Include read-only workspace discovery tools (`grep`, `glob`). Default: true. */
  includeSearchTools?: boolean;
}

/**
 * Sovereign Coding Agent toolset (`read`, `write`, `edit`, `grep`, `glob`, `bash`)
 * built exclusively on Kernel `/fs` and `/process` capabilities.
 */
export function createCodingTools(options: CodingToolsOptions = {}): ToolDefinition[] {
  const defaultCwd = options.defaultCwd ?? "/workspace";
  const tools: ToolDefinition[] = [
    createReadTool(),
    createViewImageTool(),
    createWriteTool(),
    createEditTool(),
    ...(options.includeSearchTools !== false
      ? [createGrepTool(defaultCwd), createGlobTool(defaultCwd)]
      : []),
    createBashTool(defaultCwd),
    createBashStatusTool(),
    createBashStopTool(),
    createBashWaitTool(),
    createProcessTool(defaultCwd),
    ...createGitReviewTools(defaultCwd),
    createDeliverFileTool(),
  ];
  return tools;
}

export {
  createBashTool,
  createProcessTool,
  createEditTool,
  createGlobTool,
  createGrepTool,
  createReadTool,
  createViewImageTool,
  createWriteTool,
};
export { applyCodingOutputLimit, type OutputLimitOptions } from "./output-limit.js";
