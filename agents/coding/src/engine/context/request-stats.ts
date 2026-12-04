import { estimateMessagesTokens, estimateRequestTokens } from "@duya/ai/catalog";
import type { ModelCompleteRequest } from "@duya/ai/schema";
import type { CodingRequestContext } from "../../wire/conversation.js";
import type { resolveContextBudget } from "./budget.js";

export function captureRequestContext(
  request: ModelCompleteRequest,
  budget: ReturnType<typeof resolveContextBudget>,
  inputTokens: number,
  outputLimit: number | undefined,
  isMcp: (name: string) => boolean,
): CodingRequestContext {
  const messages = estimateMessagesTokens(request.messages);
  const system = estimateRequestTokens({ system: request.system, messages: [] });
  const mcp = request.tools?.filter(tool => isMcp(tool.name)) ?? [];
  const mcpTools = estimateRequestTokens({ messages: [], tools: mcp });
  return {
    messages,
    system,
    tools: Math.max(0, inputTokens - messages - system - mcpTools),
    mcpTools,
    ...(budget.knownWindow !== undefined ? {
      window: budget.knownWindow,
      // A smaller per-call output limit does not alter the planner's input budget.
      inputLimit: budget.inputLimit,
      safetyTokens: budget.safetyTokens,
    } : {}),
    ...(outputLimit !== undefined ? { outputLimit } : {}),
  };
}
