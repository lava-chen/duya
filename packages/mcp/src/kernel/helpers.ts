import type { InvokeReply } from "@duya-ai/protocol";

export {
  buildCollisionFreeToolNames,
  MCP_KERNEL_ROOT_PREFIX,
  parseMcpResourceUri,
  sanitizeToolInputSchema,
} from "../schema/uri.js";

// These fields carry an opaque identity across the existing Kernel ABI. The
// provider consumes the argument before forwarding the original tool payload.
export const MCP_BINDING_SCHEMA_KEY = "x-duya-mcp-binding";
export const MCP_BINDING_ARG = "__duya_mcp_expected_binding";

export function formatMcpContentSummary(content: unknown): string {
  if (!Array.isArray(content)) {
    return typeof content === "string" ? content : JSON.stringify(content ?? "");
  }
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") {
      parts.push(b.text);
    } else if (b.type === "resource" && b.resource && typeof b.resource === "object") {
      const r = b.resource as Record<string, unknown>;
      if (typeof r.text === "string") {
        parts.push(r.text);
      } else {
        parts.push(`[MCP resource: ${String(r.uri ?? "unknown")}]`);
      }
    } else if (b.type === "image" || b.type === "audio") {
      parts.push(`[MCP ${String(b.type)} content: ${String(b.mimeType ?? "unknown")}]`);
    } else if (b.type === "resource_link") {
      parts.push(`[MCP resource_link: ${String(b.uri ?? "")}]`);
    }
  }
  return parts.join("\n");
}

/**
 * Normalizes a Kernel reply from `/ext/mcp/<serverId>/tools/<tool>` into a standard
 * tool result (`ok`, `output`, `error`), honoring MCP `isError: true`.
 */
export function normalizeMcpInvokeReply(reply: Pick<InvokeReply, "output">): {
  ok: boolean;
  output: unknown;
  error?: string;
} {
  const raw = reply.output;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const isErr = obj.isError === true;
    const text = formatMcpContentSummary(obj.content);
    const structured =
      obj.structuredContent && typeof obj.structuredContent === "object"
        ? obj.structuredContent
        : undefined;

    const output = structured
      ? { text, structuredContent: structured, ...(obj.truncated ? { truncated: true } : {}) }
      : text || raw;

    if (isErr) {
      return {
        ok: false,
        output,
        error: text || "MCP tool returned isError: true",
      };
    }
    return { ok: true, output };
  }
  return { ok: true, output: raw };
}
