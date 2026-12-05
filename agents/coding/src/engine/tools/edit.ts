import {
  isCancelledError,
  type ToolDefinition,
  type ToolExecOutcome,
  type ToolInvokeContext,
} from "../shared.js";
import { editCapability } from "./filesystem.js";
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
    capability: editCapability,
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
        const readOut = readRes.output && typeof readRes.output === "object" && !Array.isArray(readRes.output)
          ? readRes.output
          : {};
        const readFailure = (error: string): ToolExecOutcome => ({
          kind: "done",
          callId: readRes.call_id,
          ok: false,
          output: null,
          error,
        });
        // A partial read can still carry the full-file ETag. CAS alone cannot
        // prevent replacing that intact file with an edited prefix.
        if (readOut.eof !== true || typeof readOut.total_size !== "number" || readOut.bytes_read !== readOut.total_size) {
          return readFailure(`Cannot edit ${filePath}: complete file content is unavailable`);
        }
        const { data: content, etag } = readOut;
        if (readOut.encoding !== "utf8" || typeof content !== "string") {
          return readFailure(`Cannot edit ${filePath}: file content is not UTF-8 text`);
        }
        if (typeof etag !== "string" || !etag.trim()) {
          return readFailure(`Cannot edit ${filePath}: the file version (ETag) is unavailable`);
        }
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
          : content.replace(oldText, () => newText);
        const writeArgs = {
          path: filePath,
          data: updated,
          encoding: "utf8",
          precondition: { mode: "if_match", etag },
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
