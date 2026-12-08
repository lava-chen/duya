import type { RuntimeHandle, ToolExecResult } from "../shared.js";
import type { CodingControlState } from "../../protocol.js";
import { artifactPathFor } from "../context/observation-mask.js";
import { canWriteArtifact } from "./registry.js";

export interface OutputLimitOptions {
  /** Inline token ceiling before head/tail truncation + offload. Default 1500. */
  maxInlineTokens?: number;
  /** Inline line ceiling before head/tail truncation + offload. Default 100. */
  maxInlineLines?: number;
  /** Lines kept from the start (data shapes/headers usually live here). Default 25. */
  headLines?: number;
  /** Lines kept from the end (stack traces and summaries usually live here). Default 45. */
  tailLines?: number;
  /** Artifact root; logs go to `{artifactDir}/{actorId}/{toolCallId}.log`. */
  artifactDir?: string;
  /**
   * Tools that bound their own output and must not be head/tail-truncated.
   * `read` paginates by line: truncating source files would force re-read loops.
   */
  exemptTools?: ReadonlyArray<string>;
  /** @deprecated Use `maxInlineTokens`. Interpreted as ~3.5 chars per token. */
  maxInlineChars?: number;
  /** @deprecated Use `artifactDir`. */
  offloadDir?: string;
}

export const DEFAULT_ARTIFACT_DIR = "/workspace/.duya/artifacts";
const DEFAULT_MAX_INLINE_TOKENS = 1_500;
const DEFAULT_MAX_INLINE_LINES = 100;
const DEFAULT_HEAD_LINES = 25;
const DEFAULT_TAIL_LINES = 45;
const CHARS_PER_TOKEN = 3.5;

export interface ResolvedOutputLimit {
  maxInlineTokens: number;
  maxInlineLines: number;
  headLines: number;
  tailLines: number;
  artifactDir: string;
  exemptTools: ReadonlySet<string>;
}

export function resolveOutputLimit(options: OutputLimitOptions = {}): ResolvedOutputLimit {
  return {
    maxInlineTokens:
      options.maxInlineTokens ??
      (options.maxInlineChars !== undefined
        ? Math.ceil(options.maxInlineChars / CHARS_PER_TOKEN)
        : DEFAULT_MAX_INLINE_TOKENS),
    maxInlineLines: options.maxInlineLines ?? DEFAULT_MAX_INLINE_LINES,
    headLines: options.headLines ?? DEFAULT_HEAD_LINES,
    tailLines: options.tailLines ?? DEFAULT_TAIL_LINES,
    artifactDir: options.artifactDir ?? options.offloadDir ?? DEFAULT_ARTIFACT_DIR,
    exemptTools: new Set(options.exemptTools ?? ["read", "read_file", "grep", "search_files", "glob"]),
  };
}

function safeJson(value: unknown, indent?: number): string {
  try {
    return JSON.stringify(value, null, indent) ?? "";
  } catch {
    return String(value);
  }
}

function isOverLimit(text: string, limit: ResolvedOutputLimit): boolean {
  if (text.length / CHARS_PER_TOKEN > limit.maxInlineTokens) return true;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10 && ++lines > limit.maxInlineLines) return true;
  }
  return false;
}

/**
 * Line-addressable artifact body. JSON-encoding `stdout` would collapse it into one
 * escaped line, defeating `grep` + line-range `read` on the saved log.
 */
export function formatArtifactContent(output: unknown, error?: string): string {
  const parts: string[] = [];
  if (error) parts.push(`=== error ===\n${error}`);
  if (typeof output === "string") {
    parts.push(output);
  } else if (output && typeof output === "object" && !Array.isArray(output)) {
    const meta: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(output as Record<string, unknown>)) {
      if (typeof value === "string" && value.includes("\n")) {
        parts.push(`=== ${key} ===\n${value}`);
      } else {
        meta[key] = value;
      }
    }
    if (Object.keys(meta).length > 0) parts.push(`=== meta ===\n${safeJson(meta, 2)}`);
  } else if (output !== null && output !== undefined) {
    parts.push(safeJson(output, 2));
  }
  return parts.join("\n");
}

/** Keeps `headLines` + pointer + `tailLines`, then enforces the token ceiling for very long lines. */
export function truncateLines(text: string, limit: ResolvedOutputLimit, pointer: string): string {
  const lines = text.split("\n");
  let result = text;
  if (lines.length > limit.headLines + limit.tailLines) {
    const omitted = lines.length - limit.headLines - limit.tailLines;
    result = [
      ...lines.slice(0, limit.headLines),
      `... [${omitted} lines omitted${pointer}] ...`,
      ...lines.slice(-limit.tailLines),
    ].join("\n");
  }
  const maxChars = Math.floor(limit.maxInlineTokens * CHARS_PER_TOKEN);
  if (result.length > maxChars) {
    const head = Math.floor(maxChars * 0.35);
    const tail = Math.max(0, maxChars - head - 160);
    const omitted = result.length - head - tail;
    result = `${result.slice(0, head)}\n... [${omitted} chars omitted${pointer}] ...\n${tail > 0 ? result.slice(-tail) : ""}`;
  }
  return result;
}

const ignoredDirs = new Set<string>();

/** Writes a self-ignoring `.gitignore` so artifacts never show up in the user's `git status`. */
export async function ensureArtifactDirIgnored(
  rt: RuntimeHandle<CodingControlState>,
  artifactDir: string,
): Promise<void> {
  if (ignoredDirs.has(artifactDir)) return;
  try {
    await rt.fs.write(`${artifactDir.replace(/\/+$/, "")}/.gitignore`, "*\n", { createParents: true });
    ignoredDirs.add(artifactDir);
  } catch {
    // Best effort: a missing .gitignore must not block offloading.
  }
}

export async function writeToolArtifact(
  rt: RuntimeHandle<CodingControlState>,
  artifactDir: string,
  toolCallId: string,
  content: string,
): Promise<string | undefined> {
  const path = artifactPathFor(artifactDir, rt.actorId, toolCallId);
  try {
    const grants = await rt.kernel.actors.capabilities();
    if (!canWriteArtifact(grants, rt.mounts, rt.workspace, path)) return undefined;
    await rt.fs.write(path, content, { createParents: true });
    const ignorePath = `${artifactDir.replace(/\/+$/, "")}/.gitignore`;
    if (canWriteArtifact(grants, rt.mounts, rt.workspace, ignorePath)) {
      await ensureArtifactDirIgnored(rt, artifactDir);
    }
    return path;
  } catch {
    // Best-effort offload: if /fs write is denied or unavailable, still truncate inline safely.
    return undefined;
  }
}

/**
 * L0.5 admission control, applied synchronously to every tool result before it is
 * persisted. Oversized outputs are saved in full as a line-addressable artifact and
 * replaced inline by head + pointer + tail.
 */
export async function applyCodingOutputLimit(
  result: ToolExecResult,
  rt: RuntimeHandle<CodingControlState>,
  options: OutputLimitOptions = {},
): Promise<ToolExecResult> {
  const limit = resolveOutputLimit(options);
  // Tool search already bounds its own JSON; truncating a schema or reference makes it unusable.
  if (result.toolName === "tool_search" || limit.exemptTools.has(result.toolName)) return result;

  const output = result.output;
  const measured = typeof output === "string" ? output : safeJson(output);
  const stringFields =
    output && typeof output === "object" && !Array.isArray(output)
      ? Object.entries(output as Record<string, unknown>).filter(
          (kv): kv is [string, string] => typeof kv[1] === "string",
        )
      : [];
  const overFields = stringFields.filter(([, value]) => isOverLimit(value, limit));
  const overall =
    isOverLimit(typeof output === "string" ? output : formatArtifactContent(output), limit) ||
    measured.length / CHARS_PER_TOKEN > limit.maxInlineTokens;
  if (!overall && overFields.length === 0) return result;

  const persistedPath = await writeToolArtifact(
    rt,
    limit.artifactDir,
    result.toolCallId,
    formatArtifactContent(output, result.error),
  );
  const pointer = persistedPath
    ? `; full output: ${persistedPath} (grep it, then read a line range)`
    : "";

  let truncated: unknown;
  if (typeof output === "string") {
    truncated = truncateLines(output, limit, pointer);
  } else if (stringFields.length > 0) {
    // Truncate streams individually so structured fields (exit_code, etc.) survive.
    const copy: Record<string, unknown> = { ...(output as Record<string, unknown>) };
    for (const [key, value] of overFields) copy[key] = truncateLines(value, limit, pointer);
    const stillTooBig =
      overFields.length === 0 || safeJson(copy).length / CHARS_PER_TOKEN > limit.maxInlineTokens * 1.5;
    truncated = stillTooBig ? truncateLines(formatArtifactContent(copy), limit, pointer) : copy;
  } else {
    truncated = truncateLines(formatArtifactContent(output), limit, pointer);
  }

  return {
    ...result,
    output: truncated,
    ...(persistedPath ? { offloadedPath: persistedPath } : {}),
  };
}
