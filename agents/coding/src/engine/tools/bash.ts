import { setTimeout as sleep } from "node:timers/promises";
import type { JsonValue } from "@duya-ai/protocol";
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
    return { ok: true, output: { job_id: out.job_id, status: "running", cursor: 0, ...(typeof out.detached === "boolean" ? { detached: out.detached } : {}) } };
  }
  if (out.exit_code === 0 && !out.timed_out) return { ok: true, output };
  return { ok: false, output, error: out.timed_out ? "command timed out" : `exit code ${String(out.exit_code ?? "unknown")}` };
}

export function createBashTool(defaultCwd = "/workspace"): ToolDefinition {
  return {
    capability: { kind: "process", mode: "shell" },
    readOnly: false,
    streamOnTrapResume: true,
    definition: {
      name: "bash",
      description:
        "Execute a shell command inside the Kernel-confined workspace. With background=true, return a job ID immediately; use bash_status or bash_stop to manage it. Completion is visible in the session inbox.",
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command passed to sh -c" },
          cwd: { type: "string", description: `Mounted cwd (default ${defaultCwd})` },
          timeoutMs: { type: "integer", description: "Optional timeout in ms" },
          background: { type: "boolean", description: "Run as a managed background job" },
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

const jobIdSchema = { type: "string", description: "Job ID returned by bash" };
const MAX_STATUS_WAIT_MS = 2_000;

function jobId(input: Record<string, unknown>): string {
  if (typeof input.job_id !== "string" || !/^[A-Za-z0-9_:-]{1,128}$/.test(input.job_id)) {
    throw new Error("job_id is required");
  }
  return input.job_id;
}

function integer(value: unknown, label: string, max: number): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new Error(`${label} must be an integer from 0 to ${max}`);
  }
  return value;
}

export function createBashStatusTool(): ToolDefinition {
  return {
    readOnly: true,
    definition: {
      name: "bash_status",
      description: "Read a job in this session and page through its logs. Pass the returned next_seq as cursor. A short wait only observes the job; it never stops it.",
      inputSchema: {
        type: "object",
        properties: {
          job_id: jobIdSchema,
          cursor: { type: "integer", minimum: 0 },
          wait_ms: { type: "integer", minimum: 0, maximum: MAX_STATUS_WAIT_MS },
        },
        required: ["job_id"],
      },
    },
    async execute(input, ctx) {
      try {
        const id = jobId(input);
        const cursor = integer(input.cursor, "cursor", Number.MAX_SAFE_INTEGER);
        const deadline = performance.now() + integer(input.wait_ms, "wait_ms", MAX_STATUS_WAIT_MS);
        if (!ctx.kernel.readProcessJob) throw new Error("This Kernel does not support managed jobs");
        while (true) {
          ctx.abortSignal?.throwIfAborted();
          const status = await ctx.kernel.readProcessJob(id, cursor);
          ctx.abortSignal?.throwIfAborted();
          const remaining = deadline - performance.now();
          if (status.status !== "running" || status.next_seq > cursor || status.log_gap || remaining <= 0) {
            const { output, ...snapshot } = status;
            // Output bytes come from the log cursor only, not from the terminal summary.
            const result = output && typeof output === "object" && !Array.isArray(output)
              ? { exit_code: output.exit_code, timed_out: output.timed_out }
              : undefined;
            return { kind: "done", ok: true, output: { job_id: id, ...snapshot, ...(result ? { result } : {}) } };
          }
          await sleep(Math.min(remaining, 100), undefined, { signal: ctx.abortSignal });
        }
      } catch (err) {
        ctx.abortSignal?.throwIfAborted();
        return toFailure(err);
      }
    },
  };
}

export function createBashStopTool(): ToolDefinition {
  return {
    readOnly: false,
    definition: {
      name: "bash_stop",
      description: "Request cancellation of one background Bash job owned by this session. Use bash_status to confirm its terminal state.",
      inputSchema: { type: "object", properties: { job_id: jobIdSchema }, required: ["job_id"] },
    },
    async execute(input, ctx) {
      try {
        const id = jobId(input);
        ctx.abortSignal?.throwIfAborted();
        if (!ctx.kernel.cancelProcessJob) throw new Error("This Kernel does not support stopping managed jobs");
        const status = await ctx.kernel.cancelProcessJob(id);
        return { kind: "done", ok: true, output: { job_id: id, ...status } };
      } catch (err) {
        ctx.abortSignal?.throwIfAborted();
        return toFailure(err);
      }
    },
  };
}
