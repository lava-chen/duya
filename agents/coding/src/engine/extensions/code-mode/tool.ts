import type { ToolDefinition } from "../types.js";
import { inlineSignatures } from "./discovery.js";
import { markCodeModeTool } from "./policy.js";
import { runCodeMode } from "./runtime.js";
import type { CodeModeLimits } from "./types.js";

export function createCodeModeTool(reads: readonly ToolDefinition[], limits?: Partial<CodeModeLimits>): ToolDefinition {
  return markCodeModeTool({
    readOnly: false,
    definition: {
      name: "code_mode",
      description: [
        "Run a JavaScript async body in an isolated Worker to compose Coding's available built-in read-only tools. Use an explicit return with JSON data.",
        "Await tools.search(query, namespace?) for tool_ref values; await tools.describe(tool_ref) for the schema signature; await tools.call(tool_ref, args) for the original tool's JSON output; when a session store is available, await tools.store.get(key), tools.store.set(key, value, desc?), or tools.store.list() to persist JSON across calls. Promise.all can run independent calls concurrently. Use built-in refs exactly as shown. Permissions and mode restrictions still apply. No writes, shell, network, MCP, recursive code mode or approval waits.",
        inlineSignatures(reads),
      ].join("\n"),
      inputSchema: { type: "object", additionalProperties: false, required: ["code"],
        properties: { code: { type: "string", minLength: 1, description: "Async JavaScript body, not an async function declaration. Include return." } } },
    },
    async execute(input, ctx) {
      if (!ctx.codeMode?.isAllowed()) return { kind: "done", ok: false, output: null, error: "Code Mode is unavailable in this mode." };
      if (typeof input.code !== "string" || Object.keys(input).some(key => key !== "code")) {
        return { kind: "done", ok: false, output: { ok: false, error: { code: "invalid_script", message: "Provide a JavaScript code string.", completed_calls: 0, logs: [] } } };
      }
      const output = await runCodeMode(input.code, ctx.codeMode, limits);
      return { kind: "done", ok: output.ok, output, ...(!output.ok ? { error: output.error.message } : {}) };
    },
  }, reads);
}
