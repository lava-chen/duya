import {
  isCancelledError,
  type ToolDefinition,
  type ToolExecOutcome,
  type ToolInvokeContext,
} from "../shared.js";
import { readCapability } from "./filesystem.js";

/** Default page size when no range is requested; keeps one read from flooding the context. */
export const DEFAULT_READ_PAGE_LINES = 400;
/** Explicit ranges are honoured up to this many lines. */
export const MAX_READ_RANGE_LINES = 2_000;
/** Saved tool logs are re-read in small windows: grep first, then read a line range. */
export const ARTIFACT_READ_PAGE_LINES = 150;
const MAX_LINE_CHARS = 2_000;
const ARTIFACT_PATH_MARKER = "/.duya/artifacts/";

function toFailure(err: unknown): ToolExecOutcome {
  if (isCancelledError(err)) throw err;
  const callId =
    err && typeof err === "object" && typeof (err as { callId?: unknown }).callId === "string"
      ? (err as { callId: string }).callId
      : undefined;
  return {
    kind: "done",
    ...(callId ? { callId } : {}),
    ok: false,
    output: null,
    error: err instanceof Error ? err.message : String(err),
  };
}

export interface LineSlice {
  text: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  /** Set when lines remain after `endLine`, so the model knows how to continue. */
  nextStartLine?: number;
}

export function formatLineSlice(
  text: string,
  startLine: number | undefined,
  endLine: number | undefined,
  maxLines: number,
): LineSlice {
  const lines = text.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const totalLines = lines.length;
  const from = Math.max(1, Math.floor(startLine ?? 1));
  const requestedTo = Math.floor(endLine ?? totalLines);
  const to = Math.min(totalLines, requestedTo, from + maxLines - 1);
  const slice = lines
    .slice(from - 1, to)
    .map((line, i) => {
      const clipped = line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}… [line truncated]` : line;
      return `${from + i}: ${clipped}`;
    })
    .join("\n");
  return {
    text: slice,
    startLine: from,
    endLine: to,
    totalLines,
    ...(to < totalLines ? { nextStartLine: to + 1 } : {}),
  };
}

export function createReadTool(): ToolDefinition {
  return {
    capability: readCapability,
    readOnly: true,
    definition: {
      name: "read",
      description:
        `Read a UTF-8 text file from a mounted path (e.g. /workspace/src/index.ts). Returns numbered lines, at most ${DEFAULT_READ_PAGE_LINES} per call unless a range is given (max ${MAX_READ_RANGE_LINES}); continue with startLine=nextStartLine. Saved tool logs under .duya/artifacts are limited to ${ARTIFACT_READ_PAGE_LINES} lines per call: grep them first, then read a line range.`,
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Mounted path, e.g. /workspace/src/index.ts" },
          startLine: { type: "integer", description: "Optional 1-based start line (inclusive)" },
          endLine: { type: "integer", description: "Optional 1-based end line (inclusive)" },
          offset: { type: "integer", description: "Byte offset to start reading from (returns raw text)" },
          maxBytes: { type: "integer", description: "Maximum bytes to read (default 262144)" },
        },
        required: ["path"],
      },
    },
    async execute(input, ctx: ToolInvokeContext): Promise<ToolExecOutcome> {
      const filePath = String(input.path ?? "");
      const offset = input.offset != null ? Number(input.offset) : null;
      const maxBytes = input.maxBytes != null ? Number(input.maxBytes) : 262_144;
      const startLine = input.startLine != null ? Number(input.startLine) : undefined;
      const endLine = input.endLine != null ? Number(input.endLine) : undefined;
      const isArtifact = filePath.includes(ARTIFACT_PATH_MARKER);
      const hasRange = startLine !== undefined || endLine !== undefined;
      const maxLines = isArtifact
        ? ARTIFACT_READ_PAGE_LINES
        : hasRange
          ? MAX_READ_RANGE_LINES
          : DEFAULT_READ_PAGE_LINES;
      try {
        const res = await ctx.kernel.invoke(
          "/fs",
          "read",
          {
            path: filePath,
            offset,
            max_bytes: maxBytes,
            encoding: "utf8",
          },
          { idempotencyKey: ctx.idempotencyKey, onStart: ctx.onStart },
        );
        // Byte-offset reads stay raw for callers that page by bytes.
        if (offset === null && res.output && typeof res.output === "object") {
          const out = res.output as Record<string, unknown>;
          if (typeof out.data === "string") {
            const sliced = formatLineSlice(out.data, startLine, endLine, maxLines);
            return {
              kind: "done",
              callId: res.call_id,
              ok: true,
              output: {
                ...out,
                data: sliced.text,
                startLine: sliced.startLine,
                endLine: sliced.endLine,
                totalLines: sliced.totalLines,
                ...(sliced.nextStartLine !== undefined
                  ? { nextStartLine: sliced.nextStartLine, truncated: true }
                  : {}),
              },
            };
          }
        }
        return { kind: "done", callId: res.call_id, ok: true, output: res.output };
      } catch (err) {
        return toFailure(err);
      }
    },
  };
}
