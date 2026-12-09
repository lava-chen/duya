import type { CodingControlState } from "../../../protocol.js";
import type { HarnessExtension, ToolDefinition } from "../types.js";
import { nativeCodeModeReads } from "./policy.js";
import { CODE_MODE_GUIDANCE } from "./prompt.js";
import { createCodeModeTool } from "./tool.js";
import type { CodeModeLimits } from "./types.js";

export function createCodeModeExtension(
  nativeTools: readonly ToolDefinition[], limits?: Partial<CodeModeLimits>,
): HarnessExtension<CodingControlState> {
  const reads = nativeCodeModeReads(nativeTools);
  return {
    name: "coding.code-mode",
    tools: [createCodeModeTool(reads, limits)],
    async contextSlots() { return { pinnedPrefix: [CODE_MODE_GUIDANCE] }; },
  };
}
