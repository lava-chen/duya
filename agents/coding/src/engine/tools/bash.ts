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
    output: err && typeof err === "object" && "code" in err && typeof err.code === "string"
      ? { status: err.code === "CAPABILITY_DENIED" || err.code === "TRAP_DENIED" ? "denied" : "error", error_code: err.code }
      : null,
    error: err instanceof Error ? err.message : String(err),
  };
}

export function normalizeBashReply(output: unknown): { ok: boolean; output: unknown; error?: string } {
  const out = (output ?? {}) as Partial<CodingBashOutput> & { job_id?: unknown; status?: unknown; detached?: unknown };
  if (typeof out.job_id === "string" && out.status === "running") {
    return { ok: true, output: { job_id: out.job_id, status: "running", shell: "/bin/sh", cursor: 0, ...(typeof out.detached === "boolean" ? { detached: out.detached } : {}) } };
  }
  const status = out.timed_out ? "timed_out" : out.exit_code === 0 ? "succeeded" : "failed";
  const result = { ...out, status, shell: "/bin/sh" };
  if (status === "succeeded") return { ok: true, output: result };
  return { ok: false, output: result, error: out.timed_out ? "command timed out" : `exit code ${String(out.exit_code ?? "unknown")}` };
}

export const MAX_BASH_WAIT_MS = 60_000;
const DEFAULT_SOFT_YIELD_MS = 60_000;
const INITIAL_POLL_MS = 250;
const MAX_POLL_MS = 1_000;

export type ManagedProcessStatus = "running" | "succeeded" | "failed" | "timed_out" | "cancelled";

export type ManagedProcessSnapshot<TOutput = unknown> =
  | { status: "running" }
  | { status: Exclude<ManagedProcessStatus, "running">; output?: TOutput; error?: string };

export interface ManagedProcessSpawnHandle {
  jobId: string;
  startedAt: number;
}

export interface ManagedForegroundBashOptions<TOutput = unknown> {
  command: string;
  spawn: (
    command: string,
    opts: { cwd?: string; timeoutMs?: number; signal?: AbortSignal },
  ) => Promise<ManagedProcessSpawnHandle>;
  poll: (jobId: string) => Promise<ManagedProcessSnapshot<TOutput>>;
  stop: (jobId: string) => Promise<void>;
  markDelivered: (jobId: string) => void | Promise<void>;
  cwd?: string;
  timeoutMs?: number;
  softYieldMs?: number;
  signal?: AbortSignal;
  initialPollMs?: number;
  maxPollMs?: number;
  now?: () => number;
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export type ManagedForegroundBashResult<TOutput = unknown> =
  | {
      ok: true;
      autoPromoted: true;
      jobId: string;
      startedAt: number;
      status: "running";
    }
  | {
      ok: boolean;
      autoPromoted: false;
      jobId: string;
      startedAt: number;
      status: Exclude<ManagedProcessStatus, "running">;
      output?: TOutput;
      error?: string;
    };

async function defaultWait(ms: number, signal?: AbortSignal): Promise<void> {
  await sleep(ms, undefined, signal ? { signal } : undefined);
}

/**
 * Run a managed shell command in the foreground up to `softYieldMs`, promoting
 * the still-running process in place without restarting it or resetting timers.
 */
export async function runManagedForegroundBash<TOutput = unknown>(
  opts: ManagedForegroundBashOptions<TOutput>,
): Promise<ManagedForegroundBashResult<TOutput>> {
  const {
    command,
    spawn,
    poll,
    stop,
    markDelivered,
    cwd,
    timeoutMs,
    softYieldMs = DEFAULT_SOFT_YIELD_MS,
    signal,
    initialPollMs = INITIAL_POLL_MS,
    maxPollMs = MAX_POLL_MS,
    now = () => Date.now(),
    wait = defaultWait,
  } = opts;

  signal?.throwIfAborted();
  const handle = await spawn(command, {
    ...(cwd !== undefined ? { cwd } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(signal !== undefined ? { signal } : {}),
  });

  const abortAndCleanup = async (err: unknown): Promise<never> => {
    try {
      await stop(handle.jobId);
    } finally {
      // Suppress background completion reminders for cancelled foreground runs.
      await markDelivered(handle.jobId);
    }
    throw err;
  };

  if (signal?.aborted) {
    return abortAndCleanup(signal.reason);
  }

  const deadline = now() + softYieldMs;
  let pollDelay = initialPollMs;

  try {
    while (true) {
      signal?.throwIfAborted();
      const snapshot = await poll(handle.jobId);
      signal?.throwIfAborted();

      if (snapshot.status !== "running") {
        // Mark delivered before returning inline so no duplicate background reminder fires.
        await markDelivered(handle.jobId);
        return {
          ok: snapshot.status === "succeeded",
          autoPromoted: false,
          jobId: handle.jobId,
          startedAt: handle.startedAt,
          status: snapshot.status,
          ...(snapshot.output !== undefined ? { output: snapshot.output } : {}),
          ...(snapshot.error !== undefined ? { error: snapshot.error } : {}),
        };
      }

      const remaining = deadline - now();
      if (remaining <= 0) {
        return {
          ok: true,
          autoPromoted: true,
          jobId: handle.jobId,
          startedAt: handle.startedAt,
          status: "running",
        };
      }

      await wait(Math.min(pollDelay, remaining), signal);
      pollDelay = Math.min(pollDelay * 2, maxPollMs);
    }
  } catch (err) {
    if (signal?.aborted || isCancelledError(err)) {
      const abortError = signal?.aborted && signal.reason !== undefined ? signal.reason : err;
      return abortAndCleanup(abortError);
    }
    throw err;
  }
}

export function createBashTool(defaultCwd = "/workspace"): ToolDefinition {
  return {
    capability: { kind: "process", mode: "shell" },
    readOnly: false,
    streamOnTrapResume: true,
    definition: {
      name: "bash",
      description:
        "Run a command with /bin/sh -c in the authorized workspace. Returns exit status and bounded stdout/stderr, or a job_id if a managed job is still running. Use bash_status, bash_wait, or bash_stop on that job ID.",
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string", minLength: 1, description: "Command passed to /bin/sh -c" },
          cwd: { type: "string", description: "Absolute directory path in the authorized workspace (e.g. /workspace/src). Omit to use the session’s default working directory." },
          timeoutMs: { type: "integer", minimum: 1, maximum: 3_600_000, description: "Maximum execution time in ms (default 60000)" },
          waitMs: { type: "integer", minimum: 0, maximum: MAX_BASH_WAIT_MS, description: "Time to wait before yielding a managed job ID (default 1500 ms, 0–60000). Does not stop the process." },
          background: { type: "boolean", description: "Return a managed job ID immediately instead of waiting" },
        } satisfies Record<keyof CodingBashInput, { type: string; description: string; minimum?: number; maximum?: number; minLength?: number }>,
        required: ["command"] satisfies Array<keyof CodingBashInput>,
      },
    },
    normalizeTrapResult(reply) {
      return normalizeBashReply(reply.output);
    },
    async execute(input, ctx: ToolInvokeContext): Promise<ToolExecOutcome> {
      if (typeof input.command !== "string" || !input.command.trim()) {
        return { kind: "done", ok: false, output: null, error: "command must be a nonempty string" };
      }
      const command = input.command;
      const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : defaultCwd;
      const timeoutMs = input.timeoutMs ?? 60_000;
      const background = input.background === true;
      if (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000) {
        return { kind: "done", ok: false, output: null, error: "timeoutMs must be an integer from 1 to 3600000" };
      }
      if (input.waitMs !== undefined &&
          (typeof input.waitMs !== "number" || !Number.isSafeInteger(input.waitMs) || input.waitMs < 0 || input.waitMs > MAX_BASH_WAIT_MS)) {
        return { kind: "done", ok: false, output: null, error: `waitMs must be an integer from 0 to ${MAX_BASH_WAIT_MS}` };
      }
      const args: Record<string, unknown> = {
        program: "/bin/sh",
        args: ["-c", command],
        cwd,
        timeout_ms: timeoutMs,
        ...(input.waitMs !== undefined ? { wait_ms: input.waitMs } : {}),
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

// Bound each model poll without skipping unread chunks. A chunk larger than
// the whole page is clipped visibly; the next poll can still progress.
function boundedLogPage<T extends { seq: number; text: string }>(chunks: readonly T[], cursor: number, limit: number) {
  const kept: T[] = [];
  let chars = 0;
  let clipped = false;
  for (const chunk of chunks) {
    const length = JSON.stringify(chunk).length;
    if (chars + length > limit) {
      if (!kept.length) {
        kept.push({ ...chunk, text: [...chunk.text].slice(-Math.max(1, Math.floor((limit - 96) / 6))).join("") });
        clipped = true;
      }
      break;
    }
    kept.push(chunk);
    chars += length;
  }
  return { chunks: kept, next_seq: kept.at(-1)?.seq ?? cursor, ...(clipped ? { chunk_truncated: true } : {}) };
}

export function createBashStatusTool(): ToolDefinition {
  return {
    readOnly: true,
    definition: {
      name: "bash_status",
      description: "Read a job in this session and page through its logs. Pass the returned next_seq as cursor. If retry_next_turn is true, stop polling until a new turn. A short wait only observes the job; it never stops it.",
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
            const { output, chunks: _chunks, ...snapshot } = status;
            const terminal = output && typeof output === "object" && !Array.isArray(output) ? output : undefined;
            const tail = (stream: JsonValue | undefined) => typeof stream === "string" ? [...stream].slice(-240).join("") : "";
            const terminal_preview = terminal && cursor === 0
              ? { stdout_tail: tail(terminal.stdout), stderr_tail: tail(terminal.stderr) } : undefined;
            const page = boundedLogPage(status.chunks, cursor, Math.max(0, 3800 - JSON.stringify(terminal_preview ?? "").length));
            const result = terminal ? { exit_code: terminal.exit_code, timed_out: terminal.timed_out,
              duration_ms: terminal.duration_ms, output_incomplete: terminal.output_incomplete } : undefined;
            return { kind: "done", ok: true, output: { job_id: id, page_from: cursor, ...snapshot, ...page,
              ...(page.chunks.length === 0 ? { next_seq: snapshot.next_seq } : {}),
              ...(terminal_preview ? { terminal_preview } : {}),
              ...(result ? { result } : {}) } };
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

/** Opt in to continuing this turn when the exact owned job finishes. */
export function createBashWaitTool(): ToolDefinition {
  return {
    definition: {
      name: "bash_wait",
      description: "Wait for one job owned by this session, then continue the current turn. Parks without polling or blocking the process. Do not use for jobs whose completion only needs an Inbox notice.",
      inputSchema: { type: "object", properties: { job_id: jobIdSchema }, required: ["job_id"] },
    },
    async execute(input, ctx) {
      try {
        const id = jobId(input);
        ctx.abortSignal?.throwIfAborted();
        if (!ctx.kernel.readProcessJob) throw new Error("This Kernel does not support managed jobs");
        // A non-owned job is rejected by the Kernel before a wait can be persisted.
        const snapshot = await ctx.kernel.readProcessJob(id);
        ctx.abortSignal?.throwIfAborted();
        if (snapshot.status === "running") {
          return { kind: "suspend", reason: "waiting_for_process_job", uiKind: "coding.wait_process", payload: { job_id: id } };
        }
        const payload = snapshot.output;
        const result = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
        return {
          kind: "done", ok: snapshot.status === "succeeded",
          output: { ...result, job_id: id, status: snapshot.status, cursor: 0, ...(snapshot.truncated ? { log_truncated: true } : {}) },
          ...(snapshot.status !== "succeeded" ? { error: snapshot.error ?? `Shell job ${snapshot.status}.` } : {}),
        };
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
