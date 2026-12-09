import { describeBuiltinTool } from "../../kits/tool-invoker.js";
import type { ToolDefinition } from "../types.js";

/** Generated from exactly the same schema/ref formatter as live discovery. */
export function inlineSignatures(reads: readonly ToolDefinition[]): string {
  return reads.map(tool => describeBuiltinTool(tool).declaration).join("\n");
}
