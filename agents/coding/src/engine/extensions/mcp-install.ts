import type { JsonValue } from "@duya-ai/protocol";
import { CODING_MCP_INSTALL_KIND, CODING_MCP_INSTALL_TOOL, parseMcpInstallProposal } from "../../wire/mcp-install.js";
import type { CommonControlState } from "../../protocol.js";
import type { HarnessExtension } from "./types.js";

export function createMcpInstallExtension<T extends CommonControlState = CommonControlState>(): HarnessExtension<T> {
  return {
    name: "mcp-install",
    tools: [{
      definition: {
        name: CODING_MCP_INSTALL_TOOL,
        description: "When the user asks to add an MCP server, propose its configuration for explicit host approval. Never include credentials. This tool does not run a process, contact a server or grant permissions.",
        inputSchema: {
          type: "object", additionalProperties: false,
          properties: {
            id: { type: "string", description: "Lowercase MCP server ID" },
            transport: {
              type: "object", additionalProperties: false,
              properties: {
                kind: { type: "string", enum: ["http", "stdio"] },
                url: { type: "string", description: "HTTPS endpoint for http" },
                command: { type: "string", description: "Executable for stdio, not shell text" },
                args: { type: "array", items: { type: "string" }, description: "Separate argv entries for stdio" },
              },
              required: ["kind"],
            },
          },
          required: ["id", "transport"],
        },
      },
      async execute(input, ctx) {
        const request = parseMcpInstallProposal(input);
        if (!request) return { kind: "done", ok: false, output: null, error: "Provide a valid MCP ID and HTTPS URL or stdio command and argument array without credentials." };
        return { kind: "suspend", reason: "awaiting_mcp_install_approval", uiKind: CODING_MCP_INSTALL_KIND,
          id: "mcp_" + (ctx.toolCallId ?? ctx.idempotencyKey), payload: request as unknown as JsonValue };
      },
    }],
  };
}
