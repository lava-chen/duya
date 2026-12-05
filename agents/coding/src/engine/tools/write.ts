import {
  isCancelledError,
  type ToolDefinition,
  type ToolExecOutcome,
  type ToolInvokeContext,
} from "../shared.js";
import { writeCapability } from "./filesystem.js";

function toFailure(err: unknown): ToolExecOutcome {
  if (isCancelledError(err)) throw err;
  const callId =
    err && typeof err === "object" && typeof (err as { callId?: unknown }).callId === "string"
      ? (err as { callId: string }).callId
      : undefined;
  return {
    kind: "done",
    ...(callId ? { callId } : {}),
    ok: false,
    output: null,
    error: err instanceof Error ? err.message : String(err),
  };
}

export function createWriteTool(): ToolDefinition {
  return {
    capability: writeCapability,
    readOnly: false,
    definition: {
      name: "write",
      description: "Write UTF-8 text content to a mounted path, creating parent directories if needed.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          data: { type: "string" },
        },
        required: ["path", "data"],
      },
    },
    async execute(input, ctx: ToolInvokeContext): Promise<ToolExecOutcome> {
      const filePath = String(input.path ?? "");
      const data = String(input.data ?? "");
      const args = {
        path: filePath,
        data,
        encoding: "utf8",
        precondition: { mode: "any" },
        create_parents: true,
      };
      try {
        const res = await ctx.kernel.invoke("/fs", "write", args, {
          idempotencyKey: ctx.idempotencyKey,
          onTrap: "return_pending",
          onStart: ctx.onStart,
        });
        if (res.effect_status === "trap_pending" && res.trap_id) {
          return {
            kind: "trap_pending",
            callId: res.call_id,
            trapId: res.trap_id,
            idempotencyKey: ctx.idempotencyKey,
            resource: "/fs",
            action: "write",
            args,
          };
        }
        return { kind: "done", callId: res.call_id, ok: true, output: res.output };
      } catch (err) {
        return toFailure(err);
      }
    },
  };
}
