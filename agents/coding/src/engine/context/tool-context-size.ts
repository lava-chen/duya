import type { ModelCompleteRequest } from "@duya/ai/schema";

export interface ToolContextContribution {
  readonly toolName: string;
  readonly argumentBytes: number;
  readonly argumentTokens?: number;
  readonly resultBytes: number;
  readonly resultTokens?: number;
  readonly itemCount: number;
}

export interface LargestToolContextItem {
  readonly kind: "arguments" | "result";
  readonly toolName: string;
  readonly bytes: number;
  readonly tokens?: number;
}

export interface ToolContextBreakdown {
  readonly argumentBytes: number;
  readonly argumentTokens?: number;
  readonly resultBytes: number;
  readonly resultTokens?: number;
  readonly itemCount: number;
  readonly tools: readonly ToolContextContribution[];
  readonly largest?: LargestToolContextItem;
}

interface MutableContribution {
  toolName: string;
  argumentBytes: number;
  argumentTokens: number;
  argumentTokensValid: boolean;
  resultBytes: number;
  resultTokens: number;
  resultTokensValid: boolean;
  itemCount: number;
}

function safeStringify(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    // Fail open on cyclic structures or non-JSON values (e.g. BigInt).
    return undefined;
  }
}

function safeEstimate(
  estimator: ((text: string) => number) | undefined,
  text: string,
): number | undefined {
  if (!estimator) return undefined;
  try {
    const tokens = estimator(text);
    return Number.isFinite(tokens) ? tokens : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Attributes serialized tool arguments and tool results across messages to
 * their originating tool name. Correlates `tool_result.toolUseId` back to
 * `tool_use.name` (falling back to `"unknown"`).
 *
 * Fails open on unserializable arguments or a throwing token estimator: byte
 * counts are preserved for all readable payloads while affected token fields
 * are omitted rather than reporting misleading partial sums.
 */
export function measureToolContextBreakdown(
  messages: ModelCompleteRequest["messages"],
  estimator?: (text: string) => number,
): ToolContextBreakdown {
  const toolNameById = new Map<string, string>();
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === "tool_use") {
        toolNameById.set(block.id, block.name);
      }
    }
  }

  const byTool = new Map<string, MutableContribution>();
  const getOrCreate = (toolName: string): MutableContribution => {
    let entry = byTool.get(toolName);
    if (!entry) {
      entry = {
        toolName,
        argumentBytes: 0,
        argumentTokens: 0,
        argumentTokensValid: estimator !== undefined,
        resultBytes: 0,
        resultTokens: 0,
        resultTokensValid: estimator !== undefined,
        itemCount: 0,
      };
      byTool.set(toolName, entry);
    }
    return entry;
  };

  let totalArgumentBytes = 0;
  let totalArgumentTokens = 0;
  let totalArgumentTokensValid = estimator !== undefined;
  let totalResultBytes = 0;
  let totalResultTokens = 0;
  let totalResultTokensValid = estimator !== undefined;
  let totalItemCount = 0;
  let largest: LargestToolContextItem | undefined;

  const recordLargest = (
    kind: "arguments" | "result",
    toolName: string,
    bytes: number,
    tokens: number | undefined,
  ): void => {
    if (bytes > 0 && (!largest || bytes > largest.bytes)) {
      largest = {
        kind,
        toolName,
        bytes,
        ...(tokens !== undefined ? { tokens } : {}),
      };
    }
  };

  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === "tool_use") {
        const entry = getOrCreate(block.name);
        entry.itemCount += 1;
        totalItemCount += 1;

        const serialized = safeStringify(block.input);
        if (serialized === undefined) {
          entry.argumentTokensValid = false;
          totalArgumentTokensValid = false;
          continue;
        }

        const bytes = Buffer.byteLength(serialized, "utf8");
        const tokens = safeEstimate(estimator, serialized);

        entry.argumentBytes += bytes;
        totalArgumentBytes += bytes;
        if (tokens === undefined) {
          entry.argumentTokensValid = false;
          totalArgumentTokensValid = false;
        } else {
          entry.argumentTokens += tokens;
          totalArgumentTokens += tokens;
        }
        recordLargest("arguments", block.name, bytes, tokens);
      } else if (block.type === "tool_result") {
        const toolName = toolNameById.get(block.toolUseId) ?? "unknown";
        const entry = getOrCreate(toolName);
        entry.itemCount += 1;
        totalItemCount += 1;

        const bytes = Buffer.byteLength(block.content, "utf8");
        const tokens = safeEstimate(estimator, block.content);

        entry.resultBytes += bytes;
        totalResultBytes += bytes;
        if (tokens === undefined) {
          entry.resultTokensValid = false;
          totalResultTokensValid = false;
        } else {
          entry.resultTokens += tokens;
          totalResultTokens += tokens;
        }
        recordLargest("result", toolName, bytes, tokens);
      }
    }
  }

  const tools: ToolContextContribution[] = Array.from(byTool.values())
    .sort((a, b) => {
      const byteDelta = (b.argumentBytes + b.resultBytes) - (a.argumentBytes + a.resultBytes);
      return byteDelta !== 0 ? byteDelta : a.toolName.localeCompare(b.toolName);
    })
    .map((entry) => ({
      toolName: entry.toolName,
      argumentBytes: entry.argumentBytes,
      ...(entry.argumentTokensValid ? { argumentTokens: entry.argumentTokens } : {}),
      resultBytes: entry.resultBytes,
      ...(entry.resultTokensValid ? { resultTokens: entry.resultTokens } : {}),
      itemCount: entry.itemCount,
    }));

  return {
    argumentBytes: totalArgumentBytes,
    ...(totalArgumentTokensValid ? { argumentTokens: totalArgumentTokens } : {}),
    resultBytes: totalResultBytes,
    ...(totalResultTokensValid ? { resultTokens: totalResultTokens } : {}),
    itemCount: totalItemCount,
    tools,
    ...(largest !== undefined ? { largest } : {}),
  };
}
