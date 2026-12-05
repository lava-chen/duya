import { expect, it } from "vitest";
import type { ChannelMessage, StateEntryRecord } from "@duya/protocol";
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
