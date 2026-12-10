import { VIEW_IMAGE_TOOL, viewImageReceipt } from "../../wire/view-image.js";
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

export function isShellPreviewTool(name: string): boolean {
  return name === "bash" || name === "run_shell" || name === "process" || name === "bash_status" || name === "bash_wait";
}

export function shellPreviewChars(output: unknown): number {
  if (typeof output === "string") return safeJson(output).length;
  if (!output || typeof output !== "object" || Array.isArray(output)) return 0;
  const record = output as Record<string, unknown>;
  return ["stdout", "stderr"].reduce((sum, key) =>
    sum + (typeof record[key] === "string" ? safeJson(record[key]).length : 0),
    (Array.isArray(record.chunks) && record.chunks.length ? safeJson(record.chunks).length : 0)
      + (record.terminal_preview ? safeJson(record.terminal_preview).length : 0));
}

function limitShellPreview(result: ToolExecResult, limit: ResolvedOutputLimit, remainingChars?: number): ToolExecResult {
  const chars = Math.max(0, Math.min(Math.floor(limit.maxInlineTokens * CHARS_PER_TOKEN) - 600, remainingChars ?? Infinity));
  const output = result.output;
  if (typeof output === "string") {
    return { ...result, output: truncateLines(output, { ...limit, maxInlineTokens: chars / CHARS_PER_TOKEN }, "") };
  }
  if (!output || typeof output !== "object" || Array.isArray(output)) return result;
  const copy: Record<string, unknown> = { ...output };
  if (result.toolName === "bash_status" && Array.isArray(copy.chunks)) {
    if (shellPreviewChars(copy) <= chars) return result;
    const page: unknown[] = [];
    const previewChars = copy.terminal_preview ? safeJson(copy.terminal_preview).length : 0;
    if (previewChars > chars) delete copy.terminal_preview;
    let used = 2 + (copy.terminal_preview ? previewChars : 0);
    for (const chunk of copy.chunks) {
      const length = safeJson(chunk).length + 1;
      if (used + length > chars) break;
      used += length;
      page.push(chunk);
    }
    const last = page.at(-1) as { seq?: number } | undefined;
    return { ...result, output: { ...copy, chunks: page,
      next_seq: last?.seq ?? (copy.chunks.length ? copy.page_from : copy.next_seq),
      preview_truncated: true,
      ...(!page.length && copy.chunks.length ? { preview_budget_exhausted: true, retry_next_turn: true } : {}),
    } };
  }
  const streams = ["stdout", "stderr"].filter(key => typeof copy[key] === "string" && copy[key] !== "");
  if (!streams.length) return result;
  const splitLines = Math.max(1, Math.floor(limit.maxInlineLines / streams.length));
  const clip = (text: string, room: number, lines: number): string => {
    if (!room) return "";
    if (safeJson(text).length <= room && text.split("\n").length <= lines) return text;
    const parts = text.split("\n");
    const head = parts.slice(0, Math.min(8, Math.floor(lines / 5))).join("\n");
    const tail = parts.slice(-Math.max(1, lines - 9)).join("\n");
    const mark = "\n… [preview omitted] …\n";
    if (room < 80) return "";
    const take = (value: string, fromEnd: boolean, max: number): string => {
      const points = [...value];
      if (fromEnd) points.reverse();
      let used = 0;
      let end = 0;
      for (const ch of points) {
        const size = safeJson(ch).length - 2;
        if (used + size > max) break;
        used += size;
        end++;
      }
      const keep = points.slice(0, end);
      return (fromEnd ? keep.reverse() : keep).join("");
    };
    const headRoom = Math.floor(room * .15);
    return take(head, false, headRoom) + mark + take(tail, true, room - headRoom - safeJson(mark).length - 2);
  };
  let changed = false;
  const total = shellPreviewChars(output);
  const totalLines = streams.reduce((sum, key) => sum + String(copy[key]).split("\n").length, 0);
  if (total <= chars && totalLines <= limit.maxInlineLines) return result;
  let remaining = chars;
  for (const [idx, key] of streams.entries()) {
    const text = String(copy[key]);
    const preview = clip(text, Math.floor(remaining / (streams.length - idx)), splitLines);
    if (preview !== text) changed = true;
    copy[key] = preview;
    remaining = Math.max(0, remaining - safeJson(preview).length);
  }
  if (changed) copy.preview_truncated = true;
  if (chars === 0) copy.preview_budget_exhausted = true;
  return { ...result, output: copy };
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
  remainingShellChars?: number,
): Promise<ToolExecResult> {
  const limit = resolveOutputLimit(options);
  if (isShellPreviewTool(result.toolName)) return limitShellPreview(result, limit, remainingShellChars);
  // Tool search and archived history bound their own JSON; do not break cursors
  // or write retrieved conversation text out to a workspace artifact.
  if (result.toolName === VIEW_IMAGE_TOOL && result.ok && viewImageReceipt(result.output)) return result;
  if (result.toolName === "tool_search" || result.toolName === "conversation_history" ||
      limit.exemptTools.has(result.toolName)) return result;

  const output = result.output;
  const measured = typeof output === "string" ? output : safeJson(output);
  // Preserve the built-in bounded Code Mode envelope; its 64 KiB hard JSON result
  // cap plus diagnostic overhead is already lower than this defensive check.
  if (result.toolName === "code_mode" && output && typeof output === "object" &&
      !Array.isArray(output) && "ok" in output && output.ok === result.ok &&
      Buffer.byteLength(measured) <= 72 * 1024) return result;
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
