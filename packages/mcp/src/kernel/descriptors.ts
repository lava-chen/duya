import { MCP_BINDING_SCHEMA_KEY } from "./helpers.js";
import type { JsonValue, ResourceDescriptor } from "@duya-ai/protocol";
import type { McpDiscoveredCatalog } from "../schema/config.js";
import type { McpToolAnnotations } from "../schema/protocol.js";
import {
  buildMcpPromptsResource,
  buildMcpResourcesResource,
  buildMcpToolResource,
  sanitizeToolInputSchema,
} from "../schema/uri.js";
import type { McpRuntimeServerSpec } from "../manager.js";

function formatAnnotationTags(annotations?: McpToolAnnotations): string {
  if (!annotations) return "";
  const tags: string[] = [];
  if (annotations.readOnlyHint) tags.push("read-only");
  if (annotations.destructiveHint) tags.push("destructive");
  if (annotations.idempotentHint) tags.push("idempotent");
  if (annotations.openWorldHint) tags.push("open-world");
  return tags.length > 0 ? ` [${tags.join(", ")}]` : "";
}

/**
 * Projects a server's discovered MCP catalog into Kernel `ResourceDescriptor[]`
 * under `/ext/mcp/<serverId>/`. Never includes secrets, URLs, or host paths.
 */
export function buildServerDescriptors(
  serverId: string,
  catalog: McpDiscoveredCatalog,
  spec: Pick<McpRuntimeServerSpec, "trustReadOnlyHints" | "connectorToolMode" | "displayName">,
  getBinding?: (toolName: string) => string | null,
): ResourceDescriptor[] {
  const descriptors: ResourceDescriptor[] = [];

  for (const tool of catalog.tools) {
    const binding = getBinding?.(tool.name);
    if (spec.connectorToolMode && !binding) continue;
    const resource = buildMcpToolResource(serverId, tool.name, spec.connectorToolMode ? binding : undefined);
    const sideEffect = !(spec.trustReadOnlyHints === true && tool.annotations?.readOnlyHint === true);
    const baseDesc = tool.description?.trim() || `MCP tool ${tool.name}`;
    // Publish only the provider name, never the private account label.
    const provider = spec.connectorToolMode && /^duya-connection-[a-f0-9]{24}$/.test(serverId)
      ? spec.displayName?.split(" · ")[0] : undefined;
    const prefix = provider && /^[\p{L}\p{N} ._-]{1,64}$/u.test(provider) ? "[App: " + provider + "] " : "";
    const description = prefix + baseDesc + formatAnnotationTags(tool.annotations);

    const inputSchema = sanitizeToolInputSchema(tool.inputSchema);
    delete inputSchema[MCP_BINDING_SCHEMA_KEY];
    if (binding) inputSchema[MCP_BINDING_SCHEMA_KEY] = binding;

    descriptors.push({
      resource,
      action: "call",
      description,
      args_schema: inputSchema as JsonValue,
      result_schema: null,
      side_effect: sideEffect,
      fast_path: false,
    });
  }

  if (catalog.capabilities.resources) {
    const resUri = buildMcpResourcesResource(serverId);
    descriptors.push(
      {
        resource: resUri,
        action: "list",
        description: `List MCP resources exposed by server '${serverId}'`,
        args_schema: { type: "object", properties: {} },
        result_schema: null,
        side_effect: false,
        fast_path: true,
      },
      {
        resource: resUri,
        action: "list_templates",
        description: `List MCP resource templates exposed by server '${serverId}'`,
        args_schema: { type: "object", properties: {} },
        result_schema: null,
        side_effect: false,
        fast_path: true,
      },
      {
        resource: resUri,
        action: "read",
        description: `Read an MCP resource URI from server '${serverId}'`,
        args_schema: {
          type: "object",
          properties: { uri: { type: "string" } },
          required: ["uri"],
        },
        result_schema: null,
        side_effect: false,
        fast_path: true,
      },
    );
  }

  if (catalog.capabilities.prompts) {
    const promptUri = buildMcpPromptsResource(serverId);
    descriptors.push(
      {
        resource: promptUri,
        action: "list",
        description: `List MCP prompts exposed by server '${serverId}'`,
        args_schema: { type: "object", properties: {} },
        result_schema: null,
        side_effect: false,
        fast_path: true,
      },
      {
        resource: promptUri,
        action: "get",
        description: `Render an MCP prompt from server '${serverId}'`,
        args_schema: {
          type: "object",
          properties: {
            name: { type: "string" },
            arguments: { type: "object", additionalProperties: { type: "string" } },
          },
          required: ["name"],
        },
        result_schema: null,
        side_effect: false,
        fast_path: true,
      },
    );
  }

  return descriptors;
}
