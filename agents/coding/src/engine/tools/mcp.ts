import type { ToolCapability } from "./capability.js";
import type { JsonValue } from "@duya-ai/protocol";

export function resourceCapability(resource: string, action: string, schema?: JsonValue): ToolCapability {
  return { kind: "resources", targets: [{ resource, action, ...(schema === undefined ? {} : { schema }) }] };
}

export function serverCapability(servers: ReadonlySet<string>, kind: "resources" | "prompts", action: string): ToolCapability {
  return {
    kind: "resources",
    targets: [...servers].map((server) => ({ resource: `/ext/mcp/${server}/${kind}`, action })),
  };
}
