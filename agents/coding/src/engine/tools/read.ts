import { posix } from "node:path";
import type { JsonValue } from "@duya-ai/protocol";
import {
  isCancelledError,
  type ToolDefinition,
  type ToolExecOutcome,
  type ToolInvokeContext,
} from "../shared.js";
import { readCapability } from "./filesystem.js";
import { assertReadablePath } from "./read-guards.js";
import { loadDisabledSkillPaths, SKILL_PREFERENCES_MOUNT } from "../kits/skills.js";

export const DEFAULT_READ_PAGE_LINES = 400;
export const MAX_READ_RANGE_LINES = 2_000;
export const ARTIFACT_READ_PAGE_LINES = 150;
export const READ_PAGE_BYTES = 8_192;
const MIN_READ_BYTES = 4;
const ARTIFACT_PATH_MARKER = "/.duya/artifacts/";

type TextPageParams = {
  path: string;
  startLine?: number;
  endLine?: number;
  offset?: number;
  maxBytes?: number;
  cursor?: string;
  version?: string;
};

function integer(value: unknown, min: number, max: number, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function optionalToken(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value || value.length > 512) throw new Error(`Invalid ${name}`);
  return value;
}

export const READ_TEXT_DESCRIPTION =
  "Read one bounded text page from an authorized file. Use 1-based startLine/endLine or a 0-based byte offset, never both. Continue with nextCursor. Binary files return metadata instead of Base64. A partialLine can be continued without shell access.";

export const READ_TEXT_INPUT_SCHEMA = {
  type: "object",
  properties: {
    path: { type: "string", description: "Absolute workspace file path, e.g. /workspace/src/index.ts" },
    startLine: { type: "integer", minimum: 1, description: "First line to read (1-based)" },
    endLine: { type: "integer", minimum: 1, description: "Last requested line (inclusive)" },
    offset: { type: "integer", minimum: 0, description: "Byte offset at a UTF-8 character boundary; cannot be combined with a line range" },
    maxBytes: { type: "integer", minimum: MIN_READ_BYTES, maximum: READ_PAGE_BYTES, description: "Raw content limit in bytes per page" },
    cursor: { type: "string", description: "nextCursor from this file; replaces the offset or line range" },
    version: { type: "string", description: "File version from a prior response; fails if the file changed" },
  },
  required: ["path"],
  additionalProperties: false,
};

type ReadConnection = Pick<ToolInvokeContext["kernel"], "invoke">;

/** Shared model-facing contract for Coding and Coordinator. Never falls back to shell. */
export async function readTextPage(
  kernel: ReadConnection,
  input: Record<string, unknown> | TextPageParams,
  options: { idempotencyKey?: string; onStart?: (id: string) => void; signal?: AbortSignal } = {},
): Promise<{ callId: string; output: JsonValue }> {
  const path = input.path;
  if (typeof path !== "string" || !path.startsWith("/")) throw new Error("path must be an absolute workspace file path");
  assertReadablePath(path);
  const startLine = integer(input.startLine, 1, Number.MAX_SAFE_INTEGER, "startLine");
  const endLine = integer(input.endLine, 1, Number.MAX_SAFE_INTEGER, "endLine");
  const offset = integer(input.offset, 0, Number.MAX_SAFE_INTEGER, "offset");
  const cursor = optionalToken(input.cursor, "cursor");
  const version = optionalToken(input.version, "version");
  const maxBytes = integer(input.maxBytes, MIN_READ_BYTES, READ_PAGE_BYTES, "maxBytes") ?? READ_PAGE_BYTES;
  if (cursor && (startLine !== undefined || endLine !== undefined || offset !== undefined)) {
    throw new Error("cursor cannot be combined with a line range or byte offset");
  }
  if (offset !== undefined && (startLine !== undefined || endLine !== undefined)) {
    throw new Error("A line range and byte offset are mutually exclusive");
  }
  if (endLine !== undefined && endLine < (startLine ?? 1)) throw new Error("endLine must not precede startLine");

  const maxLines = path.includes(ARTIFACT_PATH_MARKER)
    ? ARTIFACT_READ_PAGE_LINES
    : endLine !== undefined ? MAX_READ_RANGE_LINES : DEFAULT_READ_PAGE_LINES;
  const reply = await kernel.invoke("/fs", "read", {
    path, text_page: {
      max_bytes: maxBytes, max_lines: maxLines,
      ...(startLine === undefined ? {} : { start_line: startLine }),
      ...(endLine === undefined ? {} : { end_line: endLine }),
      ...(offset === undefined ? {} : { offset }),
      ...(cursor ? { cursor } : {}),
      ...(version ? { version } : {}),
    },
  }, options);
  const out = reply.output;
  if (!out || typeof out !== "object" || Array.isArray(out) || out.kind !== "text_page") {
    throw new Error("This execution environment does not support text paging. Update its Kernel or worker.");
  }
  if ((out.encoding !== "utf8" && out.encoding !== "binary") ||
      (out.mode !== "line" && out.mode !== "byte") || typeof out.data !== "string") {
    throw new Error("The file worker returned an invalid text page");
  }
  return {
    callId: reply.call_id,
    output: {
      mode: out.mode,
      encoding: out.encoding,
      data: out.encoding === "binary" ? "" : out.data,
      startOffset: out.offset ?? 0,
      eof: out.eof === true,
      bytesRead: out.bytes_read ?? 0,
      totalBytes: out.total_size ?? 0,
      ...(typeof out.start_line === "number" ? { startLine: out.start_line } : {}),
      ...(typeof out.end_line === "number" ? { endLine: out.end_line } : {}),
      ...(typeof out.total_lines === "number" ? { totalLines: out.total_lines } : {}),
      ...(out.partial_line === true ? { partialLine: true } : {}),
      ...(typeof out.next_cursor === "string" ? { nextCursor: out.next_cursor } : {}),
      ...(typeof out.version === "string" ? { version: out.version } : {}),
      ...(typeof out.scanned_bytes === "number" ? { scannedBytes: out.scanned_bytes } : {}),
      ...(out.encoding === "binary" ? { notice: "No text was returned; use an appropriate image viewer or binary parser." } : {}),
    },
  };
}

export function createReadTool(): ToolDefinition {
  return {
    capability: readCapability,
    readOnly: true,
    definition: { name: "read", description: READ_TEXT_DESCRIPTION, inputSchema: READ_TEXT_INPUT_SCHEMA },
    async execute(input, ctx: ToolInvokeContext): Promise<ToolExecOutcome> {
      try {
        const path = typeof input.path === "string" && input.path.startsWith("/") ? posix.normalize(input.path) : "";
        // A disabled managed Skill cannot be loaded as an instruction via read,
        // even if an earlier catalog still names it. Ordinary workspace reads
        // and real filesystem permissions remain the Kernel's responsibility.
        if (ctx.fs && path.startsWith("/agent/") && path.endsWith("/SKILL.md") &&
          ctx.mounts?.some(mount => mount.mode === "read_only" && mount.virtual_path === SKILL_PREFERENCES_MOUNT) &&
          (await loadDisabledSkillPaths(ctx.fs)).has(path)) {
          return { kind: "done", ok: false, output: null, error: "This Skill is disabled. Choose an available Skill or ask the user to re-enable it." };
        }
        const page = await readTextPage(ctx.kernel, input, {
          idempotencyKey: ctx.idempotencyKey, onStart: ctx.onStart, signal: ctx.abortSignal,
        });
        return { kind: "done", ...page, ok: true };
      } catch (err) {
        if (isCancelledError(err)) throw err;
        return {
          kind: "done", ok: false, output: null,
          ...(err && typeof err === "object" && "callId" in err && typeof err.callId === "string"
            ? { callId: err.callId } : {}),
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}
