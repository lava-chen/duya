import type { JsonValue } from "@duya/protocol";
import {
  isCancelledError,
  type ToolDefinition,
  type ToolExecOutcome,
  type ToolInvokeContext,
} from "../../extensions/types.js";

export interface CodingToolsOptions {
  defaultCwd?: string;
}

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

/**
 * Built-in coding tools (`read`, `write`, `edit`, `bash`) implemented strictly
 * on top of Kernel `/fs` (ETag CAS) and `/process` drivers (R7).
 */
export function createCodingTools(options: CodingToolsOptions = {}): ToolDefinition[] {

  const readTool: ToolDefinition = {
    definition: {
      name: "read",
      description: "Read a UTF-8 text file slice from a mounted path (e.g. /project/foo.ts).",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Mounted path, e.g. /project/src/index.ts" },
          offset: { type: "integer", description: "Byte offset to start reading from" },
          maxBytes: { type: "integer", description: "Maximum bytes to read (default 262144)" },
        },
        required: ["path"],
      },
    },
    async execute(input, ctx: ToolInvokeContext): Promise<ToolExecOutcome> {
      const path = String(input.path ?? "");
      const offset = input.offset != null ? Number(input.offset) : null;
      const maxBytes = input.maxBytes != null ? Number(input.maxBytes) : 262_144;
      try {
        const res = await ctx.kernel.invoke(
          "/fs",
          "read",
          {
            path,
            offset,
            max_bytes: maxBytes,
            encoding: "utf8",
          },
          { idempotencyKey: ctx.idempotencyKey, onStart: ctx.onStart },
        );
        return { kind: "done", callId: res.call_id, ok: true, output: res.output };
      } catch (err) {
        return toFailure(err);
      }
    },
  };

  const writeTool: ToolDefinition = {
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
      const path = String(input.path ?? "");
      const data = String(input.data ?? "");
      try {
        const res = await ctx.kernel.invoke(
          "/fs",
          "write",
          {
            path,
            data,
            encoding: "utf8",
            precondition: { mode: "any" },
            create_parents: true,
          },
          { idempotencyKey: ctx.idempotencyKey, onStart: ctx.onStart },
        );
        return { kind: "done", callId: res.call_id, ok: true, output: res.output };
      } catch (err) {
        return toFailure(err);
      }
    },
  };

  const editTool: ToolDefinition = {
    definition: {
      name: "edit",
      description:
        "Atomically replace a unique exact substring in an existing file using /fs ETag CAS.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          oldText: { type: "string", description: "Exact substring to replace (must occur once)" },
          newText: { type: "string", description: "Replacement text" },
        },
        required: ["path", "oldText", "newText"],
      },
    },
    async execute(input, ctx: ToolInvokeContext): Promise<ToolExecOutcome> {
      const path = String(input.path ?? "");
      const oldText = String(input.oldText ?? "");
      const newText = String(input.newText ?? "");
      if (!oldText) {
        return { kind: "done", ok: false, output: null, error: "oldText must be non-empty" };
      }
      try {
        const readRes = await ctx.kernel.invoke(
          "/fs",
          "read",
          {
            path,
            offset: null,
            max_bytes: 1_048_576,
            encoding: "utf8",
          },
          { idempotencyKey: null },
        );
        const readOut = (readRes.output ?? {}) as {
          data?: string;
          etag?: string | null;
          eof?: boolean;
          truncated?: boolean;
        };
        if (readOut.eof === false || readOut.truncated === true) {
          return {
            kind: "done",
            ok: false,
            output: null,
            error: `file exceeds 1 MiB read limit for atomic edit: ${path}`,
          };
        }
        const current = typeof readOut.data === "string" ? readOut.data : "";
        const parts = current.split(oldText);
        if (parts.length === 1) {
          return {
            kind: "done",
            ok: false,
            output: null,
            error: `oldText not found in ${path}`,
          };
        }
        if (parts.length > 2) {
          return {
            kind: "done",
            ok: false,
            output: null,
            error: `oldText matched ${parts.length - 1} times in ${path}; provide more context so it is unique`,
          };
        }

        const nextText = `${parts[0]}${newText}${parts[1]}`;
        const precondition = readOut.etag
          ? { mode: "if_match", etag: readOut.etag }
          : { mode: "any" };
        const writeRes = await ctx.kernel.invoke(
          "/fs",
          "write",
          {
            path,
            data: nextText,
            encoding: "utf8",
            precondition,
            create_parents: false,
          },
          { idempotencyKey: ctx.idempotencyKey, onStart: ctx.onStart },
        );
        return { kind: "done", callId: writeRes.call_id, ok: true, output: writeRes.output };
      } catch (err) {
        return toFailure(err);
      }
    },
  };

  const bashTool: ToolDefinition = {
    definition: {
      name: "bash",
      description: "Execute a shell command inside the Kernel-confined /process sandbox.",
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string" },
          cwd: { type: "string", description: "Mounted working directory (defaults to the session working directory)" },
        },
        required: ["command"],
      },
    },
    streamOnTrapResume: true,
    normalizeTrapResult(reply) {
      const out = (reply.output ?? {}) as { exit_code?: number };
      const ok = typeof out.exit_code === "number" ? out.exit_code === 0 : true;
      return {
        ok,
        output: reply.output,
        ...(!ok ? { error: `command exited with code ${out.exit_code}` } : {}),
      };
    },
    async execute(input, ctx: ToolInvokeContext): Promise<ToolExecOutcome> {
      const command = String(input.command ?? "");
      const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : options.defaultCwd ?? ctx.workspace?.cwd ?? ctx.mounts?.[0]?.virtual_path ?? "/workspace";
      const args: Record<string, unknown> = {
        program: "/bin/sh",
        args: ["-lc", command],
        cwd,
      };
      try {
        const res = await ctx.kernel.invoke("/process", "run", args as JsonValue, {
          idempotencyKey: ctx.idempotencyKey,
          stream: true,
          onTrap: "return_pending",
          onStart: ctx.onStart,
        });
        if (res.effect_status === "trap_pending") {
          return {
            kind: "trap_pending",
            callId: res.call_id,
            trapId: res.trap_id ?? "",
            idempotencyKey: ctx.idempotencyKey,
            resource: "/process",
            action: "run",
            args,
          };
        }
        const out = (res.output ?? {}) as { exit_code?: number };
        const ok = typeof out.exit_code === "number" ? out.exit_code === 0 : true;
        return {
          kind: "done",
          callId: res.call_id,
          ok,
          output: res.output,
          ...(!ok ? { error: `command exited with code ${out.exit_code}` } : {}),
        };
      } catch (err) {
        return toFailure(err);
      }
    },
  };

  return [readTool, writeTool, editTool, bashTool];
}
