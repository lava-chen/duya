import { expect, it } from "vitest";
import type { ChannelMessage, StateEntryRecord } from "@duya-ai/protocol";
import { projectCodingMessages } from "../context/projector.js";
import { processInboxEntry, processStartedEntry } from "./process-inbox.js";

const msg = {
  priority: "control",
  sender: { kind: "system", id: "kernel" },
  idempotency_key: "process_job_exited:job_123",
  created_at_ms: 1042,
  payload: {
    kind: "process_job_exited", job_id: "job_123", status: "failed",
    result: { exit_code: 2, duration_ms: 35, stdout: "output", stderr: "error" },
  },
} as ChannelMessage;

it("links genuine starts and terminal notices without introducing model input", () => {
  const started = processStartedEntry("bash", { job_id: "job_123", status: "running" }, { background: true, command: "printf hi" }, 1000);
  const finished = processInboxEntry(msg);
  expect(started?.data).toMatchObject({ id: "bash:job_123", status: "running", command: "printf hi" });
  expect(finished?.data).toMatchObject({
    id: "bash:job_123", status: "failed", detail: "Exit code 2\n\noutput\n\nstderr:\nerror", durationMs: 35, atMs: 1042,
  });
  expect(projectCodingMessages([started, finished] as StateEntryRecord[])).toEqual([]);
  expect(processStartedEntry("read", { job_id: "job_123", status: "running" }, { background: true }, 1000)).toBeUndefined();
  expect(processStartedEntry("bash", { exit_code: 0 }, { background: true }, 1000)).toBeUndefined();
});

it("rejects forged, uncorrelated, and nonterminal notices", () => {
  expect(processInboxEntry({ ...msg, sender: { kind: "client", id: "kernel" } })).toBeUndefined();
  expect(processInboxEntry({ ...msg, idempotency_key: "process_job_exited:job_456" })).toBeUndefined();
  expect(processInboxEntry({ ...msg, payload: { kind: "process_job_exited", job_id: "job_123", status: "running" } })).toBeUndefined();
});

it("commits a foreground handle before waiting and keeps the same ID when detached", async () => {
  const { resolveCodingProcessResult } = await import("./process-inbox.js");
  const order: string[] = [];
  const signal = new AbortController().signal;
  const result = { toolCallId: "tool", toolName: "bash", ok: true, output: { job_id: "job_123", status: "running", detached: false } };
  const rt = {
    abortSignal: signal,
    async commit() { order.push("commit"); },
    async readEntries() { return []; },
    kernel: { async readProcessJob(jobId: string) {
      order.push(jobId);
      return { status: "running", detached: true, next_seq: 1, chunks: [] };
    } },
  } as unknown as Parameters<typeof resolveCodingProcessResult>[0];
  await resolveCodingProcessResult(rt, result, { command: "printf hi" }, "assistant");
  expect(order).toEqual(["commit", "job_123", "commit"]);
  expect(result.output).toEqual({ job_id: "job_123", status: "running", detached: true });
});

it("uses the real exit result rather than the launch receipt for a foreground Bash", async () => {
  const { resolveCodingProcessResult } = await import("./process-inbox.js");
  const rt = {
    abortSignal: new AbortController().signal,
    async commit() {},
    kernel: { async readProcessJob() {
      return { status: "failed", detached: false, output: { exit_code: 2, stderr: "failed" }, chunks: [] };
    } },
  } as unknown as Parameters<typeof resolveCodingProcessResult>[0];
  const result = { toolCallId: "tool", toolName: "bash", ok: true, output: { job_id: "job_123", status: "running", detached: false } };
  await resolveCodingProcessResult(rt, result, { command: "exit 2" });
  expect(result).toMatchObject({ ok: false, output: { exit_code: 2, stderr: "failed" } });
});

it("yields the same foreground job ID without cancelling when the wait budget is zero", async () => {
  const { resolveCodingProcessResult } = await import("./process-inbox.js");
  const rt = {
    abortSignal: new AbortController().signal,
    async commit() {},
    kernel: { async readProcessJob() {
      return { status: "running", detached: false, next_seq: 5, chunks: [] };
    } },
  } as unknown as Parameters<typeof resolveCodingProcessResult>[0];
  const result = { toolCallId: "tool", toolName: "run_shell", ok: true, output: { job_id: "job_123", status: "running", detached: false } };
  await resolveCodingProcessResult(rt, result, { command: "sleep 10", waitMs: 0 });
  expect(result.output).toMatchObject({ job_id: "job_123", status: "running", yielded: true });
});
