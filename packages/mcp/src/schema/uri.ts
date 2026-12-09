import { McpError } from "./errors.js";

export const MCP_KERNEL_ROOT_PREFIX = "/ext/mcp/" as const;
export const SERVER_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_TOOL_SEGMENT_BYTES = 256;
const DEFAULT_MAX_LLM_TOOL_NAME_LEN = 64;

/**
 * Validates a canonical MCP server ID (`^[a-z0-9][a-z0-9_-]{0,63}$`).
 */
export function assertValidServerId(serverId: string): string {
  if (!SERVER_ID_REGEX.test(serverId)) {
    throw new McpError({
      code: "invalid_config",
      serverId,
      message: `Invalid MCP server ID '${serverId}': must match ${SERVER_ID_REGEX.source}`,
    });
  }
  return serverId;
}

function sanitizeIdSegment(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "unnamed";
}

/**
 * Deterministic 8-char lowercase hex hash (FNV-1a 32-bit over UTF-8 bytes).
 * Pure TypeScript / browser-safe (no `node:crypto`).
 */
export function shortHashHex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i]!;
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * Builds a collision-resistant, canonical Kernel server ID for plugin-owned MCP servers:
 * `plugin__<pluginId>__<localName>` (truncated with deterministic hash if > 64 chars).
 */
export function buildPluginServerId(pluginId: string, localName: string): string {
  const p = sanitizeIdSegment(pluginId);
  const n = sanitizeIdSegment(localName);
  const candidate = `plugin__${p}__${n}`;
  if (candidate.length <= 64 && SERVER_ID_REGEX.test(candidate)) {
    return candidate;
  }
  const suffix = `_${shortHashHex(`${pluginId}\0${localName}`)}`;
  const truncated = candidate.slice(0, 64 - suffix.length).replace(/-+$/, "");
  return `${truncated}${suffix}`;
}

/**
 * Lossless, path-safe single-segment encoding for MCP tool names in Kernel URIs.
 * Only `[A-Za-z0-9_-]` pass through verbatim; everything else (including `.`, `/`, `:`, `%`,
 * whitespace, and non-ASCII UTF-8 bytes) is percent-encoded as uppercase `%XX`.
 * Guarantees zero `/`, zero `.` / `..`, and 100% lossless round-trip decoding.
 */
export function encodeMcpToolSegment(rawToolName: string): string {
  if (!rawToolName) {
    throw new McpError({
      code: "invalid_uri",
      message: "MCP tool name must not be empty",
    });
  }
  const bytes = new TextEncoder().encode(rawToolName);
  let encoded = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    const isSafe =
      (b >= 0x41 && b <= 0x5a) || // A-Z
      (b >= 0x61 && b <= 0x7a) || // a-z
      (b >= 0x30 && b <= 0x39) || // 0-9
      b === 0x5f || // _
      b === 0x2d; // -
    if (isSafe) {
      encoded += String.fromCharCode(b);
    } else {
      encoded += `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  if (encoded.length > MAX_TOOL_SEGMENT_BYTES) {
    throw new McpError({
      code: "invalid_uri",
      toolName: rawToolName,
      message: `Encoded MCP tool name exceeds ${MAX_TOOL_SEGMENT_BYTES} bytes`,
    });
  }
  return encoded;
}

/**
 * Losslessly decodes a single-segment encoded MCP tool name from a Kernel URI.
 */
export function decodeMcpToolSegment(encodedSegment: string): string {
  if (!encodedSegment || encodedSegment.includes("/") || encodedSegment === "." || encodedSegment === "..") {
    throw new McpError({
      code: "invalid_uri",
      message: `Invalid encoded MCP tool segment '${encodedSegment}'`,
    });
  }
  const bytes: number[] = [];
  for (let i = 0; i < encodedSegment.length; i++) {
    const ch = encodedSegment[i]!;
    if (ch === "%") {
      const hex = encodedSegment.slice(i + 1, i + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(hex)) {
        throw new McpError({
          code: "invalid_uri",
          message: `Malformed percent escape in MCP tool segment '${encodedSegment}'`,
        });
      }
      bytes.push(parseInt(hex, 16));
      i += 2;
    } else {
      bytes.push(encodedSegment.charCodeAt(i));
    }
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
}

export function buildMcpServerPrefix(serverId: string): string {
  assertValidServerId(serverId);
  return `${MCP_KERNEL_ROOT_PREFIX}${serverId}/`;
}

export function buildMcpToolResource(serverId: string, rawToolName: string, binding?: string | null): string {
  return `${buildMcpServerPrefix(serverId)}tools/${encodeMcpToolSegment(rawToolName)}${binding ? "/" + binding : ""}`;
}

export function buildMcpResourcesResource(serverId: string): string {
  return `${buildMcpServerPrefix(serverId)}resources`;
}

export function buildMcpPromptsResource(serverId: string): string {
  return `${buildMcpServerPrefix(serverId)}prompts`;
}

export type ParsedMcpResourceUri =
  | { kind: "tool"; serverId: string; toolName: string; encodedToolName: string; binding?: string }
  | { kind: "resources"; serverId: string }
  | { kind: "prompts"; serverId: string };

/**
 * Parses a Kernel resource URI under `/ext/mcp/<serverId>/...`.
 * Returns `null` if the URI is not a valid MCP resource URI.
 */
export function parseMcpResourceUri(resource: string): ParsedMcpResourceUri | null {
  if (!resource.startsWith(MCP_KERNEL_ROOT_PREFIX)) return null;
  const rest = resource.slice(MCP_KERNEL_ROOT_PREFIX.length);
  const parts = rest.split("/");
  const serverId = parts[0];
  if (!serverId || !SERVER_ID_REGEX.test(serverId)) return null;

  if (parts.length === 2 && parts[1] === "resources") {
    return { kind: "resources", serverId };
  }
  if (parts.length === 2 && parts[1] === "prompts") {
    return { kind: "prompts", serverId };
  }
  const binding = parts[3];
  if ((parts.length === 3 || (parts.length === 4 && /^[a-f0-9]{64}$/u.test(binding ?? ""))) &&
      parts[1] === "tools" && parts[2]) {
    try {
      const toolName = decodeMcpToolSegment(parts[2]);
      return { kind: "tool", serverId, toolName, encodedToolName: parts[2], ...(binding ? { binding } : {}) };
    } catch {
      return null;
    }
  }
  return null;
}

export interface LlmToolNameInput {
  serverId: string;
  toolName: string;
}

export interface BuildCollisionFreeToolNamesOptions {
  maxLength?: number;
  prefix?: string;
}

/**
 * Assigns deterministic, LLM-safe (`^[a-zA-Z0-9_-]{1,64}$`), collision-free tool names.
 *
 * Unlike naive length-only truncation, this detects collisions even BELOW 64 chars
 * (e.g. `get.user` vs `get_user` both sanitizing to `mcp__srv__get_user`) and appends
 * a deterministic 8-char hash suffix to every colliding or oversized name.
 */
export function buildCollisionFreeToolNames(
  items: ReadonlyArray<LlmToolNameInput>,
  options: BuildCollisionFreeToolNamesOptions = {},
): Map<string, string> {
  const maxLength = Math.max(16, options.maxLength ?? DEFAULT_MAX_LLM_TOOL_NAME_LEN);
  const prefix = options.prefix ?? "mcp";

  const baseCandidates = items.map((item) => {
    const key = `${item.serverId}\0${item.toolName}`;
    const sanitizedTool = item.toolName.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "tool";
    const base = `${prefix}__${item.serverId}__${sanitizedTool}`;
    return { key, base };
  });

  const counts = new Map<string, number>();
  for (const c of baseCandidates) {
    counts.set(c.base, (counts.get(c.base) ?? 0) + 1);
  }

  const assigned = new Map<string, string>();
  const usedNames = new Set<string>();

  for (const c of baseCandidates) {
    const needsHash = c.base.length > maxLength || (counts.get(c.base) ?? 0) > 1;
    let finalName: string;
    if (!needsHash) {
      finalName = c.base;
    } else {
      const hash = shortHashHex(c.key);
      const suffix = `_${hash}`;
      const head = c.base.slice(0, maxLength - suffix.length).replace(/_+$/, "");
      finalName = `${head}${suffix}`;
    }

    // Defensive second-pass collision guard in the astronomically rare case of a 32-bit hash clash.
    let counter = 1;
    while (usedNames.has(finalName)) {
      const disambig = `_${shortHashHex(`${c.key}#${counter++}`)}`;
      const head = c.base.slice(0, maxLength - disambig.length).replace(/_+$/, "");
      finalName = `${head}${disambig}`;
    }
    usedNames.add(finalName);
    assigned.set(c.key, finalName);
  }

  return assigned;
}

/**
 * Normalizes an MCP tool's `inputSchema` into a JSON Schema object LLM providers can accept.
 *
 * MCP 2026-07-28 (SEP-2106) allows any JSON Schema 2020-12 keyword, including `$ref` and the
 * composition keywords, so those are preserved verbatim. Only genuinely malformed schemas are
 * coerced: a non-object input, or an object that declares neither `type` nor any composition /
 * reference keyword (such a schema would be rejected by function-calling APIs).
 */
export function sanitizeToolInputSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return { type: "object", properties: {} };
  }
  const obj = schema as Record<string, unknown>;
  const out: Record<string, unknown> = { ...obj };

  const hasComposition = ["$ref", "allOf", "anyOf", "oneOf", "not"].some((k) => k in obj);
  if (out.type === undefined && !hasComposition) {
    out.type = "object";
  }
  if (
    out.type === "object" &&
    (!out.properties || typeof out.properties !== "object" || Array.isArray(out.properties))
  ) {
    out.properties = {};
  }
  return out;
}
