import type { ChannelMessage } from "@duya/protocol";
import type { CodingInboxItem } from "../../protocol.js";
import type { DraftEntryInput } from "../shared.js";

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function validJobId(jobId: unknown): jobId is string {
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
  if (toolName !== "bash" || request?.background !== true ||
      reply?.status !== "running" || !validJobId(reply.job_id)) return;
  const command = typeof request.command === "string" ? request.command.trim().slice(0, 1000) : "";
  const data = {
    kind: "coding.inbox.item",
    id: `bash:${reply.job_id}`,
    source: "bash",
    status: "running",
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
    label: `Bash ${jobId.slice(-8)}`,
    ...(detail ? { detail } : {}),
    ...(typeof result?.duration_ms === "number" && Number.isSafeInteger(result.duration_ms) && result.duration_ms >= 0
      ? { durationMs: result.duration_ms } : {}),
    atMs: msg.created_at_ms,
  } satisfies CodingInboxItem;
  // Persist the view with the mailbox ack, without creating a user or tool message.
  return { kind: data.kind, data };
}
