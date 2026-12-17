import { isCancelledError, type DraftEntryInput, type ToolDefinition, type ToolExecResult } from "../shared.js";
import { artifactReference } from "../../wire/artifacts.js";
import { filesystemDecision } from "./registry.js";

const name = "deliver_file";

function relativePath(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 1024 || /[\\:\x00-\x1f\x7f]/u.test(value)) return;
  const parts = value.split("/");
  if (parts.some(part => !part || part === "." || part === ".." || part === ".git" || part === ".duya")) return;
  return value;
}

export function createDeliverFileTool(): ToolDefinition {
  return {
    definition: {
      name,
      description: "List a finished file requested by the user in this session's Outputs. Use after creating or updating a deliverable such as a report, figure, or export. Do not list ordinary source edits, temporary files, or tool logs. Returns an artifact reference for Markdown; does not send or copy the file.",
      inputSchema: { type: "object", additionalProperties: false, required: ["path"],
        properties: { path: { type: "string", maxLength: 1024, description: "File path relative to the primary workspace root." } },
      },
    },
    capability: { kind: "filesystem", actions: ["read", "stat"] },
    readOnly: false,
    async execute(input, ctx) {
      const path = relativePath(input.path);
      const root = ctx.workspace?.alias ?? ctx.workspace?.roots[0]?.path;
      if (!root || !ctx.fs || !path || Object.keys(input).some(key => key !== "path"))
        return { kind: "done", ok: false, output: null, error: "Use a file path relative to the primary workspace root." };
      const target = root.replace(/\/+$/u, "") + "/" + path;
      try {
        ctx.abortSignal?.throwIfAborted();
        const grants = await ctx.kernel.actors.capabilities();
        if (filesystemDecision(grants, "stat", target) !== "allow" || filesystemDecision(grants, "read", target) !== "allow")
          return { kind: "done", ok: false, output: null, error: "The file is not readable in this session." };
        ctx.abortSignal?.throwIfAborted();
        const info = await ctx.fs.stat(target, false);
        ctx.abortSignal?.throwIfAborted();
        if (!info.exists || info.kind !== "file")
          return { kind: "done", ok: false, output: null, error: "No regular file exists at that workspace path." };
        return { kind: "done", ok: true, output: { path, delivered: true, reference: artifactReference(path) } };
      } catch (error) {
        if (isCancelledError(error) || ctx.abortSignal?.aborted) throw error;
        return { kind: "done", ok: false, output: null, error: "The workspace file could not be verified." };
      }
    },
  };
}

/** Store the reference in the same commit as the verified tool result. */
export function deliveredFileEntry(result: ToolExecResult): DraftEntryInput[] {
  if (!result.ok || result.toolName !== name || !result.output || typeof result.output !== "object") return [];
  const output = result.output as Record<string, unknown>;
  const path = relativePath(output.path);
  if (!path || output.delivered !== true) return [];
  return [{ kind: "artifacts.item", data: {
    kind: "artifacts.item", artifactId: "file:" + path, artifactKind: "file", path,
  } }];
}
