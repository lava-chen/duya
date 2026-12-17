import { estimateBlockTokens, estimateMessagesTokens, estimateRequestTokens, estimateTextTokens } from "@duya/ai/catalog";
import type { ModelCompleteRequest } from "@duya/ai/schema";
import type { CodingRequestContext } from "../../wire/conversation.js";
import type { resolveContextBudget } from "./budget.js";

export type PrefixSource = { text: string; category: "projectRules" | "skills" | "memory" | "runtimeContext" };

export function captureRequestContext(
  request: ModelCompleteRequest,
  budget: ReturnType<typeof resolveContextBudget>,
  inputTokens: number,
  outputLimit: number | undefined,
  isMcp: (name: string) => boolean,
  sources: readonly PrefixSource[] = [],
  guardedInput?: number,
  mcpTarget?: (name: string) => { server: string; tool: string } | undefined,
): CodingRequestContext {
  const messages = estimateMessagesTokens(request.messages);
  const system = estimateRequestTokens({ system: request.system, messages: [] });
  const mcp = request.tools?.filter(tool => isMcp(tool.name)) ?? [];
  const mcpTools = estimateRequestTokens({ messages: [], tools: mcp });
  const prefixStats = { projectRules: 0, skills: 0, memory: 0, runtimeContext: 0 };
  const systemParts = typeof request.system === "string" ? [request.system] : (request.system ?? []).map(part => part.text);
  for (let remaining of systemParts) {
    let available = estimateTextTokens(remaining);
    for (const { text, category } of sources) {
      if (!text) continue;
      const offset = remaining.indexOf(text);
      if (offset < 0) continue;
      const tokens = Math.min(available, estimateTextTokens(text));
      prefixStats[category] += tokens;
      available -= tokens;
      remaining = remaining.slice(0, offset) + remaining.slice(offset + text.length);
    }
  }
  let attachments = 0;
  let runtimeMessages = 0;
  for (const { content } of request.messages) {
    for (const block of content) {
      if (block.type === "image" || block.type === "blob_ref") attachments += estimateBlockTokens(block);
      if (block.type === "text" && (block.text.startsWith("<coding_runtime_update>\n") ||
        block.text.startsWith("Current turn's validated references (data, not permissions): "))) {
        runtimeMessages += estimateBlockTokens(block);
      }
    }
  }
  const attributedSystem = Object.values(prefixStats).reduce((sum, value) => sum + value, 0);
  return {
    messages,
    system,
    tools: Math.max(0, inputTokens - messages - system - mcpTools),
    mcpTools,
    mcpToolDetails: mcp.map(tool => {
      const target = mcpTarget?.(tool.name);
      return { name: tool.name, ...(target ? { server: target.server, tool: target.tool } : {}),
        tokens: estimateRequestTokens({ messages: [], tools: [tool] }) };
    }),
    inputTokens,
    ...(guardedInput !== undefined ? { guardedInput } : {}),
    breakdown: {
      ...prefixStats,
      systemPrompt: Math.max(0, system - attributedSystem),
      conversation: messages - attachments - runtimeMessages,
      attachments,
      runtimeContext: prefixStats.runtimeContext + runtimeMessages,
    },
    ...(budget.knownWindow !== undefined ? {
      window: budget.knownWindow,
      inputLimit: budget.inputLimit,
      safetyTokens: budget.safetyTokens,
    } : {}),
    ...(outputLimit !== undefined ? { outputLimit } : {}),
  };
}
