import { setTimeout as wait } from "node:timers/promises";
import type { ChannelMessage } from "@duya-ai/protocol";
import type { CodingControlState, CodingInboxItem } from "../../protocol.js";
import type { DraftEntryInput, RuntimeHandle, ToolExecResult } from "../shared.js";

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

export function validJobId(jobId: unknown): jobId is string {
  return typeof jobId === "string" && /^[a-zA-Z0-9_:-]{1,128}$/.test(jobId);
}

export function processStartedEntry(
  toolName: string,
  output: unknown,
  input: unknown,
  atMs: number,
): DraftEntryInput | undefined {
  const request = object(input);
  const reply = object(output);
  if (!["bash", "run_shell"].includes(toolName) || reply?.status !== "running" || !validJobId(reply.job_id) ||
      !(request?.background === true || typeof reply.detached === "boolean")) return;
  const command = typeof request?.command === "string" ? request.command.trim().slice(0, 1000) : "";
  const data = {
    kind: "coding.inbox.item",
    id: `bash:${reply.job_id}`,
    source: "bash",
    status: "running",
    jobId: reply.job_id,
    detached: reply.detached !== false,
    label: `Bash ${reply.job_id.slice(-8)}`,
    ...(command ? { command } : {}),
    atMs,
  } satisfies CodingInboxItem;
  return { kind: data.kind, data };
}

export function processInboxEntry(msg: ChannelMessage): DraftEntryInput | undefined {
  if (msg.priority !== "control" || msg.sender.kind !== "system" || msg.sender.id !== "kernel") return;
  const payload = object(msg.payload);
  if (payload?.kind !== "process_job_exited") return;

  const jobId = payload.job_id;
  const status = payload.status;
  if (!validJobId(jobId) ||
      msg.idempotency_key !== `process_job_exited:${jobId}` ||
      (status !== "succeeded" && status !== "failed" && status !== "timed_out" && status !== "cancelled" && status !== "unknown")) return;

  const result = object(payload.result);
  // Bound the preview independently of what a particular environment driver retains.
  const rawStdout = typeof result?.stdout === "string" ? result.stdout : "";
  const rawStderr = typeof result?.stderr === "string" ? result.stderr : "";
  const stdout = rawStdout.slice(-1500).trimEnd();
  const stderr = rawStderr.slice(-1500).trimEnd();
  const truncated = result?.output_truncated === true || rawStdout.length > 1500 || rawStderr.length > 1500;
  const detail = [
    typeof result?.exit_code === "number" ? `Exit code ${result.exit_code}` : "",
    typeof payload.error === "string" ? payload.error.slice(0, 300) : "",
    stdout,
    stderr ? `stderr:\n${stderr}` : "",
    truncated ? "[Output truncated]" : "",
  ].filter(Boolean).join("\n\n");
  const data = {
    kind: "coding.inbox.item",
    id: `bash:${jobId}`,
    source: "bash",
    status,
    jobId,
    label: `Bash ${jobId.slice(-8)}`,
    ...(detail ? { detail } : {}),
    ...(typeof result?.duration_ms === "number" && Number.isSafeInteger(result.duration_ms) && result.duration_ms >= 0
      ? { durationMs: result.duration_ms } : {}),
    atMs: msg.created_at_ms,
  } satisfies CodingInboxItem;
  // Persist the view with the mailbox ack, without creating a user or tool message.
  return { kind: data.kind, data };
}

/** Preserve one tool call while the worker yields only the wait, never the process. */
export async function resolveCodingProcessResult(
  rt: RuntimeHandle<CodingControlState>,
  result: ToolExecResult,
  input: unknown,
  assistantEntryId?: string | null,
): Promise<void> {
  if (!result.ok) return;
  const started = processStartedEntry(result.toolName, result.output, input, Date.now());
  if (!started) return;
  const job = started.data as unknown as CodingInboxItem;
  if (!job.jobId) return;

  const alreadyStarted = assistantEntryId
    ? (await rt.readEntries({ stopAtEntryId: assistantEntryId })).some(entry =>
      entry.kind === started.kind && object(entry.data)?.id === job.id && object(entry.data)?.status === "running")
    : false;
  if (!alreadyStarted) await rt.commit({ appendEntries: [started] });
  if (job.detached) return;

  const readJob = rt.kernel.readProcessJob;
  if (!readJob) throw new Error("The connected Harness SDK cannot read process jobs.");
  const signal = rt.abortSignal;
  // Only the running status is needed here. The UI independently consumes logs.
  let cursor: number | undefined;
  const requestedWait = object(input)?.waitMs;
  const waitMs = typeof requestedWait === "number" && Number.isSafeInteger(requestedWait)
    ? Math.max(0, Math.min(requestedWait, 10_000)) : 1500;
  const deadline = performance.now() + waitMs;
  let pollDelayMs = 10;
  for (;;) {
    if (signal.aborted) throw Object.assign(new Error("Shell wait cancelled"), { code: "CANCELLED", callId: result.callId });
    const snapshot = await readJob.call(rt.kernel, job.jobId, cursor);
    if (signal.aborted) throw Object.assign(new Error("Shell wait cancelled"), { code: "CANCELLED", callId: result.callId });
    if (snapshot.status !== "running") {
      result.ok = snapshot.status === "succeeded";
      result.output = {
        ...object(snapshot.output),
        shell: "/bin/sh", job_id: job.jobId, cursor: 0, status: snapshot.status,
        ...(snapshot.truncated ? { log_truncated: true } : {}),
      };
      if (!result.ok) result.error = snapshot.error ?? (snapshot.status === "failed" && typeof object(snapshot.output)?.exit_code === "number"
        ? `exit code ${object(snapshot.output)?.exit_code}` : `Shell job ${snapshot.status.replace("_", " ")}.`);
      return;
    }
    if (snapshot.detached) {
      result.output = { job_id: job.jobId, status: "running", detached: true };
      await rt.commit({ appendEntries: [{
        kind: started.kind,
        data: { ...job, detached: true, atMs: Date.now() },
      }] });
      return;
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      result.output = { job_id: job.jobId, cursor: 0, status: "running", detached: false, yielded: true, shell: "/bin/sh" };
      return;
    }
    cursor = snapshot.next_seq;
    try {
      await wait(Math.min(pollDelayMs, remaining), undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
      throw Object.assign(new Error("Shell wait cancelled"), { code: "CANCELLED", callId: result.callId });
    }
    pollDelayMs = Math.min(100, pollDelayMs * 2);
  }
}
