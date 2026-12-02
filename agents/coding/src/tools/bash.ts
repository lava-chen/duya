import type { JsonValue } from "@duya/protocol";
import {
  isCancelledError,
  type ToolDefinition,
  type ToolExecOutcome,
  type ToolInvokeContext,
} from "@duya/harness";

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

export function createBashTool(defaultCwd = "/workspace"): ToolDefinition {
  return {
    readOnly: false,
    streamOnTrapResume: true,
    definition: {
      name: "bash",
      description:
        "Execute a shell command inside the Kernel-confined workspace sandbox via /process.",
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command passed to sh -c" },
          cwd: { type: "string", description: `Mounted cwd (default ${defaultCwd})` },
          timeoutMs: { type: "integer", description: "Optional timeout in ms" },
        },
        required: ["command"],
      },
    },
    normalizeTrapResult(reply) {
      const out = (reply.output ?? {}) as { exit_code?: number; timed_out?: boolean };
      const ok = out.exit_code === 0 && !out.timed_out;
      return {
        ok,
        output: reply.output,
        ...(ok
          ? {}
          : {
              error: out.timed_out
                ? "command timed out"
                : `exit code ${String(out.exit_code ?? "unknown")}`,
            }),
      };
    },
    async execute(input, ctx: ToolInvokeContext): Promise<ToolExecOutcome> {
      const command = String(input.command ?? "");
      const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : defaultCwd;
      const timeoutMs = input.timeoutMs != null ? Number(input.timeoutMs) : 60_000;
      const args: Record<string, unknown> = {
        program: "/bin/sh",
        args: ["-c", command],
        cwd,
        timeout_ms: timeoutMs,
      };
      let activeCallId: string | undefined;

      try {
        const res = await ctx.kernel.invoke("/process", "run", args as JsonValue, {
          idempotencyKey: ctx.idempotencyKey,
          onTrap: "return_pending",
          stream: true,
          onStart: (callId) => {
            activeCallId = callId;
            ctx.onStart?.(callId);
          },
          onDelta: (data, chunkIndex) => {
            ctx.onDelta?.(data, chunkIndex);
            if (ctx.emit) {
              void ctx.emit({
                topic: "tool.stdout",
                ...(activeCallId ? { correlationId: activeCallId } : {}),
                coalesce: true,
                payload: data,
              });
            }
          },
        });
        if (res.effect_status === "trap_pending" && res.trap_id) {
          return {
            kind: "trap_pending",
            callId: res.call_id,
            trapId: res.trap_id,
            idempotencyKey: ctx.idempotencyKey,
            resource: "/process",
            action: "run",
            args,
          };
        }
        const out = (res.output ?? {}) as { exit_code?: number; timed_out?: boolean };
        const ok = out.exit_code === 0 && !out.timed_out;
        return {
          kind: "done",
          callId: res.call_id,
          ok,
          output: res.output,
          ...(ok
            ? {}
            : {
                error: out.timed_out
                  ? "command timed out"
                  : `exit code ${String(out.exit_code ?? "unknown")}`,
              }),
        };
      } catch (err) {
        return toFailure(err);
      }
    },
  };
}
