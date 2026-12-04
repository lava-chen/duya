import type { McpCallToolResult, McpContentBlock } from "./protocol.js";

export const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024; // 256 KiB

export interface NormalizeMcpOutputOptions {
  /** Max total UTF-8 byte budget for the normalized tool output payload. Default 256 KiB. */
  maxOutputBytes?: number;
  /**
   * Whether to keep small binary payloads inline or degrade all binary blocks (`image`/`audio`/blob)
   * into text placeholders. Default `true` (safe degradation until `@duya/ai` supports multimodal tool results).
   */
  degradeBinaryBlocks?: boolean;
}

export interface NormalizedMcpToolOutput {
  readonly isError: boolean;
  readonly content: McpContentBlock[];
  /**
   * 2026-07-28 (SEP-2106) permits any JSON value here. Kept as `unknown` so arrays and scalars
   * survive normalization instead of being silently dropped.
   */
  readonly structuredContent?: unknown;
  readonly truncated: boolean;
  readonly originalBytes: number;
}

const encoder = new TextEncoder();

function utf8ByteLength(str: string): number {
  return encoder.encode(str).length;
}

function estimateBase64Bytes(b64: string): number {
  const len = b64.length;
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((len * 3) / 4) - padding);
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean; originalBytes: number } {
  const originalBytes = utf8ByteLength(text);
  if (originalBytes <= maxBytes) {
    return { text, truncated: false, originalBytes };
  }
  const suffix = `\n[truncated: showing ${Math.max(0, maxBytes)} of ${originalBytes} bytes]`;
  const suffixBytes = utf8ByteLength(suffix);
  const headBudget = Math.max(0, maxBytes - suffixBytes);
  // Slice safely on UTF-16 code units while respecting UTF-8 byte budget.
  let lo = 0;
  let hi = Math.min(text.length, headBudget);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (utf8ByteLength(text.slice(0, mid)) <= headBudget) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  // Avoid splitting a surrogate pair.
  let cut = lo;
  if (cut > 0 && cut < text.length) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      cut -= 1;
    }
  }
  return {
    text: `${text.slice(0, cut)}${suffix}`,
    truncated: true,
    originalBytes,
  };
}

/**
 * Normalizes and bounds an MCP `CallToolResult` so it can safely cross Kernel UDS frames
 * and enter LLM context without megabyte base64 blobs or unbounded text.
 */
export function normalizeMcpToolResult(
  raw: McpCallToolResult,
  options: NormalizeMcpOutputOptions = {},
): NormalizedMcpToolOutput {
  const maxOutputBytes = Math.max(1024, options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);
  const degradeBinary = options.degradeBinaryBlocks ?? true;
  const rawBlocks = Array.isArray(raw.content) ? raw.content : [];

  let remainingBytes = maxOutputBytes;
  let truncated = false;
  let originalBytes = 0;
  const normalizedBlocks: McpContentBlock[] = [];

  for (const block of rawBlocks) {
    if (!block || typeof block !== "object") continue;

    if (block.type === "text") {
      const text = typeof block.text === "string" ? block.text : String(block.text ?? "");
      originalBytes += utf8ByteLength(text);
      if (remainingBytes <= 0) {
        truncated = true;
        continue;
      }
      const res = truncateUtf8(text, remainingBytes);
      if (res.truncated) truncated = true;
      remainingBytes = Math.max(0, remainingBytes - utf8ByteLength(res.text));
      normalizedBlocks.push({ type: "text", text: res.text });
      continue;
    }

    if (block.type === "image" || block.type === "audio") {
      const approxBytes = estimateBase64Bytes(typeof block.data === "string" ? block.data : "");
      originalBytes += approxBytes;
      if (degradeBinary || approxBytes > remainingBytes) {
        const placeholder = `[MCP ${block.type} content omitted: mimeType=${block.mimeType || "unknown"}, bytes=${approxBytes}]`;
        remainingBytes = Math.max(0, remainingBytes - utf8ByteLength(placeholder));
        normalizedBlocks.push({ type: "text", text: placeholder });
      } else {
        remainingBytes = Math.max(0, remainingBytes - utf8ByteLength(block.data));
        normalizedBlocks.push(block);
      }
      continue;
    }

    if (block.type === "resource" && block.resource) {
      const resObj = block.resource;
      if (typeof resObj.text === "string") {
        originalBytes += utf8ByteLength(resObj.text);
        if (remainingBytes <= 0) {
          truncated = true;
          continue;
        }
        const res = truncateUtf8(resObj.text, remainingBytes);
        if (res.truncated) truncated = true;
        remainingBytes = Math.max(0, remainingBytes - utf8ByteLength(res.text));
        normalizedBlocks.push({
          type: "resource",
          resource: { ...resObj, text: res.text },
        });
      } else if (typeof resObj.blob === "string") {
        const approxBytes = estimateBase64Bytes(resObj.blob);
        originalBytes += approxBytes;
        const placeholder = `[MCP binary resource omitted: uri=${resObj.uri}, mimeType=${resObj.mimeType || "unknown"}, bytes=${approxBytes}]`;
        remainingBytes = Math.max(0, remainingBytes - utf8ByteLength(placeholder));
        normalizedBlocks.push({ type: "text", text: placeholder });
      }
      continue;
    }

    if (block.type === "resource_link") {
      const serialized = JSON.stringify(block);
      originalBytes += utf8ByteLength(serialized);
      if (utf8ByteLength(serialized) <= remainingBytes) {
        remainingBytes -= utf8ByteLength(serialized);
        normalizedBlocks.push(block);
      } else {
        truncated = true;
      }
    }
  }

  // SEP-2106 allows any JSON value, so only `undefined` means "absent".
  let structuredContent: unknown;
  if (raw.structuredContent !== undefined) {
    const serialized = JSON.stringify(raw.structuredContent) ?? "null";
    const bytes = utf8ByteLength(serialized);
    originalBytes += bytes;
    if (bytes <= remainingBytes) {
      structuredContent = raw.structuredContent;
      remainingBytes -= bytes;
    } else {
      truncated = true;
      const preview = truncateUtf8(serialized, Math.max(256, remainingBytes));
      normalizedBlocks.push({
        type: "text",
        text: `[structuredContent truncated]\n${preview.text}`,
      });
    }
  }

  return {
    isError: Boolean(raw.isError),
    content: normalizedBlocks,
    ...(structuredContent !== undefined ? { structuredContent } : {}),
    truncated,
    originalBytes,
  };
}

const SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  { pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, replacement: "$1[REDACTED]" },
  { pattern: /\b(Authorization\s*:\s*)([^\r\n]+)/gi, replacement: "$1[REDACTED]" },
  { pattern: /\b(sk-(?:ant-|proj-)?[A-Za-z0-9_-]{12,})\b/g, replacement: "[REDACTED_KEY]" },
  { pattern: /\b(gh[pousr]_[A-Za-z0-9]{16,})\b/g, replacement: "[REDACTED_TOKEN]" },
  { pattern: /\b(xox[baprs]-[A-Za-z0-9-]{12,})\b/g, replacement: "[REDACTED_TOKEN]" },
  { pattern: /\b(AIza[0-9A-Za-z_-]{20,})\b/g, replacement: "[REDACTED_KEY]" },
];

/**
 * Redacts common secret/token patterns and any caller-known secret values from logs/stderr.
 */
export function redactSecrets(text: string, knownSecrets?: ReadonlyArray<string>): string {
  let out = text;
  if (knownSecrets) {
    for (const secret of knownSecrets) {
      if (secret && secret.length >= 4) {
        out = out.split(secret).join("[REDACTED]");
      }
    }
  }
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}
