import type { JsonValue } from "@duya/protocol";
import {
  isCancelledError,
  type ToolDefinition,
  type ToolExecOutcome,
  type ToolInvokeContext,
} from "../shared.js";
import type { CodingBashInput, CodingBashOutput } from "../../protocol.js";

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

function normalizeBashReply(output: unknown): { ok: boolean; output: unknown; error?: string } {
  const out = (output ?? {}) as Partial<CodingBashOutput> & { job_id?: unknown; status?: unknown; detached?: unknown };
  if (typeof out.job_id === "string" && out.status === "running") {
    return { ok: true, output: { job_id: out.job_id, status: "running", ...(typeof out.detached === "boolean" ? { detached: out.detached } : {}) } };
  }
  if (out.exit_code === 0 && !out.timed_out) return { ok: true, output };
  return {
    ok: false,
    output,
    error: out.timed_out ? "command timed out" : `exit code ${String(out.exit_code ?? "unknown")}`,
  };
}

export function createBashTool(defaultCwd = "/workspace"): ToolDefinition {
  return {
    readOnly: false,
    streamOnTrapResume: true,
    definition: {
      name: "bash",
      description:
        "Execute a shell command under the current Kernel workspace policy. Background execution returns a job ID, not command output; the user sees completion in the session inbox. Leave background off if you need the output in this turn.",
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command passed to sh -c" },
          cwd: { type: "string", description: `Mounted cwd (default ${defaultCwd})` },
          timeoutMs: { type: "integer", description: "Optional timeout in ms" },
          background: { type: "boolean", description: "Run as a bounded background job without waiting for output (local Kernel only)" },
        } satisfies Record<keyof CodingBashInput, { type: string; description: string }>,
        required: ["command"] satisfies Array<keyof CodingBashInput>,
      },
    },
    normalizeTrapResult(reply) {
      return normalizeBashReply(reply.output);
    },
    async execute(input, ctx: ToolInvokeContext): Promise<ToolExecOutcome> {
      const command = String(input.command ?? "");
      const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : defaultCwd;
      const timeoutMs = input.timeoutMs != null ? Number(input.timeoutMs) : 60_000;
      const background = input.background === true;
      const args: Record<string, unknown> = {
        program: "/bin/sh",
        args: ["-c", command],
        cwd,
        timeout_ms: timeoutMs,
        ...(background ? { background: true } : { detachable: true }),
      };
      let activeCallId: string | undefined;

      try {
        const res = await ctx.kernel.invoke("/process", "run", args as JsonValue, {
          idempotencyKey: ctx.idempotencyKey,
          onTrap: "return_pending",
          stream: !background,
          onStart: (callId) => {
            activeCallId = callId;
            ctx.onStart?.(callId);
          },
          onDelta: (data, chunkIndex) => {
            ctx.onDelta?.(data, chunkIndex);
            if (ctx.emit) {
              // Best-effort ephemeral telemetry; never crash the actor on emit rejection.
              void ctx.emit({
                topic: "tool.stdout",
                ...(activeCallId ? { correlationId: activeCallId } : {}),
                coalesce: true,
                payload: data,
              }).catch(() => {});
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
        return { kind: "done", callId: res.call_id, ...normalizeBashReply(res.output) };
      } catch (err) {
        return toFailure(err);
      }
    },
  };
}
