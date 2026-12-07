import type { VirtualFsClient } from "@duya-ai/harness-sdk";
import type {
  HarnessExtension,
  ToolExecResult,
} from "../../extensions/types.js";
import type { CommonControlState } from "../../../protocol.js";

export interface TruncationOptions {
  maxChars?: number;
  headChars?: number;
  tailChars?: number;
  offloadDir?: string;
}

export interface TruncateToolOutputResult {
  output: unknown;
  truncated: boolean;
  offloadedPath?: string;
}

const DEFAULT_MAX_CHARS = 16_000;
const DEFAULT_HEAD_CHARS = 6_000;
const DEFAULT_TAIL_CHARS = 6_000;
const DEFAULT_OFFLOAD_DIR = "/workspace/.duya/tool-outputs";

function serializeToolOutput(output: unknown): string {
  if (typeof output === "string") return output;
  const serialized = JSON.stringify(output);
  return serialized ?? "";
}

/**
 * Head-and-tail truncates oversized tool outputs and optionally offloads the
 * full payload into the sandbox `/fs` so LLM context stays bounded without
 * losing diagnostic data.
 */
export async function truncateToolOutput(params: {
  toolCallId: string;
  output: unknown;
  fs?: VirtualFsClient;
  options?: TruncationOptions;
}): Promise<TruncateToolOutputResult> {
  const maxChars = params.options?.maxChars ?? DEFAULT_MAX_CHARS;
  const headChars = params.options?.headChars ?? DEFAULT_HEAD_CHARS;
  const tailChars = params.options?.tailChars ?? DEFAULT_TAIL_CHARS;
  const offloadDir = params.options?.offloadDir ?? DEFAULT_OFFLOAD_DIR;

  const serialized = serializeToolOutput(params.output);
  if (serialized.length <= maxChars) {
    return { output: params.output, truncated: false };
  }

  const head = serialized.slice(0, headChars);
  const tail = tailChars > 0 ? serialized.slice(-tailChars) : "";
  const omitted = Math.max(0, serialized.length - head.length - tail.length);
  let truncatedText = `${head}\n... [truncated ${omitted} chars of ${serialized.length}] ...\n${tail}`;

  let offloadedPath: string | undefined;
  if (params.fs) {
    const safeId = params.toolCallId.replace(/[^a-zA-Z0-9._-]/g, "_") || "tool_output";
    const candidatePath = `${offloadDir.replace(/\/+$/, "")}/${safeId}.txt`;
    try {
      await params.fs.write(candidatePath, serialized, {
        encoding: "utf8",
        precondition: { mode: "any" },
        createParents: true,
      });
      offloadedPath = candidatePath;
      truncatedText += `\n[full output offloaded to ${offloadedPath}]`;
    } catch {
      // Offload is best-effort: keep truncated output even if /fs is read-only or unavailable.
    }
  }

  return {
    output: truncatedText,
    truncated: true,
    ...(offloadedPath ? { offloadedPath } : {}),
  };
}

/**
 * Extension that automatically head/tail truncates oversized tool outputs
 * and offloads full content via `rt.fs`.
 */
export function createTruncationExtension<
  TControl extends CommonControlState = CommonControlState,
>(options: TruncationOptions = {}): HarnessExtension<TControl> {
  return {
    name: "truncation",
    hooks: {
      async afterToolResult(res: ToolExecResult, rt): Promise<ToolExecResult> {
        if (!res.ok || res.output === null || res.output === undefined) {
          return res;
        }
        const truncated = await truncateToolOutput({
          toolCallId: res.toolCallId,
          output: res.output,
          fs: rt.fs,
          options,
        });
        if (!truncated.truncated) {
          return res;
        }
        return {
          ...res,
          output: truncated.output,
          ...(truncated.offloadedPath ? { offloadedPath: truncated.offloadedPath } : {}),
        };
      },
    },
  };
}
