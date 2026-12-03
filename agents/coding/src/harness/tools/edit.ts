import {
  isCancelledError,
  type ToolDefinition,
  type ToolExecOutcome,
  type ToolInvokeContext,
} from "@duya/harness";
import type { CodingEditInput } from "../../protocol.js";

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

export function createEditTool(): ToolDefinition {
  return {
    readOnly: false,
    definition: {
      name: "edit",
      description:
        "Atomically replace an exact substring inside a mounted file using Kernel /fs ETag CAS (if_match).",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          oldText: { type: "string" },
          newText: { type: "string" },
          replaceAll: { type: "boolean" },
        } satisfies Record<keyof CodingEditInput, { type: string }>,
        required: ["path", "oldText", "newText"] satisfies Array<keyof CodingEditInput>,
      },
    },
    async execute(input, ctx: ToolInvokeContext): Promise<ToolExecOutcome> {
      const filePath = String(input.path ?? "");
      const oldText = String(input.oldText ?? "");
      const newText = String(input.newText ?? "");
      const replaceAll = Boolean(input.replaceAll);

      if (!oldText) {
        return { kind: "done", ok: false, output: null, error: "oldText must be non-empty" };
      }

      try {
        const readRes = await ctx.kernel.invoke(
          "/fs",
          "read",
          { path: filePath, encoding: "utf8" },
          { idempotencyKey: `${ctx.idempotencyKey}:read`, onStart: ctx.onStart },
        );
        const readOut = readRes.output as { data?: string; etag?: string | null };
        const content = readOut.data ?? "";
        const etag = readOut.etag ?? null;
        if (!content.includes(oldText)) {
          return {
            kind: "done",
            callId: readRes.call_id,
            ok: false,
            output: null,
            error: `oldText not found in ${filePath}`,
          };
        }
        if (!replaceAll && content.indexOf(oldText) !== content.lastIndexOf(oldText)) {
          return {
            kind: "done",
            callId: readRes.call_id,
            ok: false,
            output: null,
            error: `oldText matched multiple locations in ${filePath}; pass replaceAll=true or provide more context`,
          };
        }

        const updated = replaceAll
          ? content.split(oldText).join(newText)
          : content.replace(oldText, newText);
        const writeArgs = {
          path: filePath,
          data: updated,
          encoding: "utf8",
          precondition: etag ? { mode: "if_match", etag } : { mode: "any" },
          create_parents: false,
        };
        const writeRes = await ctx.kernel.invoke("/fs", "write", writeArgs, {
          idempotencyKey: ctx.idempotencyKey,
          onTrap: "return_pending",
          onStart: ctx.onStart,
        });
        if (writeRes.effect_status === "trap_pending" && writeRes.trap_id) {
          return {
            kind: "trap_pending",
            callId: writeRes.call_id,
            trapId: writeRes.trap_id,
            idempotencyKey: ctx.idempotencyKey,
            resource: "/fs",
            action: "write",
            args: writeArgs,
          };
        }
        return { kind: "done", callId: writeRes.call_id, ok: true, output: writeRes.output };
      } catch (err) {
        return toFailure(err);
      }
    },
  };
}
