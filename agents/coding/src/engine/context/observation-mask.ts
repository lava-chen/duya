import { displayViewImageResult, VIEW_IMAGE_TOOL } from "../../wire/view-image.js";
import type { ConversationToolResultEntry } from "../../protocol.js";
import { estimateTextTokens } from "./budget.js";

export const DEFAULT_MIN_MASK_TOKENS = 200;
/** Failed results keep a prefix: error text is exactly the evidence that prevents retry loops. */
const FAILED_RESULT_KEEP_CHARS = 400;

function safeJson(value: unknown, canonical = false): string {
  try {
    // Actor storage can reorder object keys when a worker restarts. The new
    // archive's short JSON receipts must serialize the same way on both sides.
    return JSON.stringify(value, canonical ? (_key, part: unknown) => {
      if (!part || typeof part !== "object" || Array.isArray(part)) return part;
      return Object.fromEntries(Object.entries(part).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    } : undefined) ?? "";
  } catch {
    return String(value);
  }
}

/** Model-facing text for a tool result; failures include both the error and any output (e.g. stderr). */
export function renderToolResultText(data: ConversationToolResultEntry): string {
  const output = data.toolName === VIEW_IMAGE_TOOL
    ? data.ok ? safeJson(displayViewImageResult(data.output) ?? { notice: "Image bytes unavailable; run view_image again." }) : ""
    : data.output === null || data.output === undefined
      ? ""
      : typeof data.output === "string"
        ? data.output
        : safeJson(data.output, data.toolName === "conversation_history");
  let text: string;
  if (data.ok) {
    text = output;
  } else {
    const error = data.error ?? "failed";
    text = output.length > 0 && output !== error ? `${error}\n${output}` : error;
  }
  if (data.offloadedPath && !text.includes(data.offloadedPath)) {
    text = `${text}\n[offloaded output: ${data.offloadedPath}]`;
  }
  return text;
}

export function artifactPathFor(artifactDir: string, actorId: string, toolCallId: string): string {
  const safe = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `${artifactDir.replace(/\/+$/, "")}/${safe(actorId)}/${safe(toolCallId)}.log`;
}

export interface MaskContext {
  /** Tool input from the originating `tool_use`, used to tell the model how to re-query. */
  readonly input?: unknown;
  /** Read-only tools are idempotent: re-running them is cheaper and fresher than an artifact. */
  readonly rerunnable: boolean;
  /** Artifact path written at mask time for non-rerunnable tools without an L0.5 offload. */
  readonly artifactPath?: string;
}

export function shouldMaskToolResult(text: string, minMaskTokens: number): boolean {
  return estimateTextTokens(text) >= minMaskTokens;
}

function summarizeInput(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const record = input as Record<string, unknown>;
  const picked: Record<string, unknown> = {};
  for (const key of ["path", "startLine", "endLine", "query", "pattern", "command", "cwd"]) {
    const value = record[key];
    if (value === undefined || value === null) continue;
    picked[key] = typeof value === "string" && value.length > 160 ? `${value.slice(0, 160)}…` : value;
  }
  return Object.keys(picked).length > 0 ? safeJson(picked) : "";
}

/**
 * Deterministic placeholder for a masked observation. Must only depend on the
 * entry and its originating call so repeated projections stay byte-identical.
 */
export function renderMaskedToolResult(
  data: ConversationToolResultEntry,
  fullText: string,
  ctx: MaskContext,
): string {
  const parts = [
    "Output masked",
    `tool=${data.toolName}`,
    `status=${data.ok ? "ok" : "error"}`,
    `size=~${estimateTextTokens(fullText)} tok`,
  ];
  const args = summarizeInput(ctx.input);
  if (args) parts.push(`args=${args}`);
  const path = data.offloadedPath ?? (ctx.rerunnable ? undefined : ctx.artifactPath);
  if (path) {
    parts.push(`full_output=${path}`);
    parts.push("inspect with grep, then read a line range");
  } else if (ctx.rerunnable) {
    parts.push("re-run the tool to view current content");
  }
  let text = `[${parts.join(" | ")}]`;
  if (!data.ok) {
    const head = fullText.slice(0, FAILED_RESULT_KEEP_CHARS);
    text += `\n${head}${fullText.length > head.length ? "…" : ""}`;
  }
  return text;
}
