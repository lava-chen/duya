import type { ToolDefinition } from "../types.js";

const V1_READS = new Set(["read", "glob", "grep"]);
const outerTools = new WeakMap<ToolDefinition, ReadonlySet<ToolDefinition>>();

/** Trust the original definitions supplied by Coding, not a reused tool name. */
export function nativeCodeModeReads(nativeTools: readonly ToolDefinition[]): readonly ToolDefinition[] {
  return nativeTools.filter(tool => tool.readOnly === true && V1_READS.has(tool.definition.name));
}

export function markCodeModeTool(tool: ToolDefinition, nativeReads: readonly ToolDefinition[]): ToolDefinition {
  outerTools.set(tool, new Set(nativeCodeModeReads(nativeReads)));
  return Object.freeze(tool);
}

export function codeModeReadScope(tool: ToolDefinition): ((candidate: ToolDefinition) => boolean) | undefined {
  const selected = outerTools.get(tool);
  if (!selected) return undefined;
  return candidate => selected.has(candidate) && candidate.readOnly === true && V1_READS.has(candidate.definition.name);
}
