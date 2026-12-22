import { expect, it, vi } from "vitest";
import type { HarnessActors } from "@duya-ai/harness-sdk";
import { readWorkerEvidence } from "./worker-evidence.js";
import type { ProjectAgent } from "./project-store.js";

const job = "job:current";
const worker: ProjectAgent = { id: "w", label: "Worker", harness: "coding", mode: "worker", status: "PARKED", lastJobId: job,
  worktree: "/workspace/.duya/worktrees/w" };
const result = (task_id = job, artifacts: string[] = [], status = "completed") => ({
  entry_id: "result", parent_id: "previous", kind: "coding.subagent_result",
  data: { task_id, summary: "Worker output, not a proof", status, artifacts, verification: ["npm test passed"], changed_files: ["file"], open_questions: [] },
});
const start = { entry_id: "start", parent_id: null, kind: "conversation.user_msg",
  data: { delegationTaskId: job, content: [{ type: "text", text: "Check the layout and report what works" }] } };
const fixture = (...pages: unknown[][]) => {
  const entries = vi.fn();
  for (const page of pages) entries.mockResolvedValueOnce({ entries: page });
  return { entries } as { entries: typeof entries } & Pick<HarnessActors, "entries">;
};

it("never looks up a stale requested job or borrows another job's receipt", async () => {
  const actors = fixture([start, result("job:older")]);
  const stat = vi.fn();
  expect(await readWorkerEvidence(actors, worker, "job:older", stat)).toMatchObject({ state: "stale_job" });
  expect(actors.entries).not.toHaveBeenCalled();
  expect(await readWorkerEvidence(actors, worker, job, stat)).toMatchObject({state:"no_committed_result_in_read_window"});
  expect(stat).not.toHaveBeenCalled();
});

it("uses the exact receipt and assignment; checks only bounded workspace artifacts", async () => {
  const actors = fixture([result(job, ["out.txt", "/workspace/sub/missing", "../elsewhere", "/host/a", "out.txt"])], [start]);
  const stat = vi.fn().mockResolvedValueOnce({exists:true,kind:"file"}).mockResolvedValueOnce({exists:false});
  expect(await readWorkerEvidence(actors, worker, job, stat)).toMatchObject({
    state:"committed_result",receipt_entry_id:"result",goal:"Check the layout and report what works",
    claimed_verification:["npm test passed"],
    artifact_checks:[
      {claimed_path:"out.txt",state:"present_now"},
      {claimed_path:"/workspace/sub/missing",state:"missing_now"},
      {claimed_path:"../elsewhere",state:"not_checked"},
      {claimed_path:"/host/a",state:"not_checked"},
    ],
  });
  expect(stat.mock.calls).toEqual([["/workspace/.duya/worktrees/w/out.txt"], ["/workspace/.duya/worktrees/w/sub/missing"]]);
  expect(actors.entries).toHaveBeenNthCalledWith(2, {actor_id:"w",head_entry_id:"previous",after_seq:null,limit:100});
});

it("preserves a text-only result; missing mapping and failed receipts do not cause filesystem access", async () => {
  const stat = vi.fn();
  expect(await readWorkerEvidence(fixture([start,result()]),worker,job,stat)).toMatchObject({
    state:"committed_result",worker_status:"completed",summary:"Worker output, not a proof",artifact_checks:[],
  });
  expect(await readWorkerEvidence(fixture([start,result(job,["out.txt"])]),{...worker,worktree:undefined},job,stat))
    .toMatchObject({artifact_checks:[{state:"not_checked"}]});
  expect(await readWorkerEvidence(fixture([start,result(job,["out.txt"],"failed")]),worker,job,stat))
    .toMatchObject({worker_status:"failed",artifact_checks:[{state:"not_checked"}]});
  expect(stat).not.toHaveBeenCalled();
});

it("records only the bounded set of regular files and never reinterprets a cleaned worktree", async () => {
  const agent: ProjectAgent = { ...worker, workspaceScope: "/workspace", jobs: {
    [job]: { jobId:job, status:"reported", startedAtMs:1, updatedAtMs:2, goal:"report" },
  } };
  const entries = [start, result(job, ["ok.md", "missing", "dir", "denied", "../invalid", "/workspace/ok.md", "a", "b", "c"])];
  const stat = vi.fn(async (path: string) => path.endsWith("/missing") ? { exists: false }
    : path.endsWith("/denied") ? null : { exists: true, kind: path.endsWith("/dir") ? "dir" : "file" });
  await readWorkerEvidence(fixture(entries), agent, job, stat);
  const evidence = agent.jobs![job]!.artifactEvidence;
  expect(evidence).toEqual({ jobId: job, actorId:"w", receiptEntryId:"result", root:worker.worktree,
    paths:["ok.md","a","b"].map(name => worker.worktree + "/" + name) });
  const cleaned = { ...structuredClone(agent), worktreeCleaned: true, worktree: undefined };
  stat.mockClear();
  await readWorkerEvidence(fixture(entries), cleaned, job, stat);
  expect(stat).not.toHaveBeenCalled();
  expect(cleaned.jobs![job]!.artifactEvidence).toEqual(evidence);
  await readWorkerEvidence(fixture(entries), agent, job, async () => ({ exists:false }));
  expect(agent.jobs![job]!.artifactEvidence).toBeUndefined();
});

it("attaches objective evidence_brief from already-fetched pages independently of self-reported claims", async () => {
  const olderCall = {
    entry_id: "old_call", entry_seq: 1, parent_id: null, kind: "conversation.assistant_turn",
    data: { content: [{ type: "tool_use", id: "tc_old", name: "write", input: { path: "older-job.ts" } }] },
  };
  const olderResult = {
    entry_id: "old_res", entry_seq: 2, parent_id: "old_call", kind: "conversation.tool_result",
    data: { toolCallId: "tc_old", ok: true },
  };
  const jobStart = {
    entry_id: "start", entry_seq: 3, parent_id: "old_res", kind: "conversation.user_msg",
    data: { delegationTaskId: job, content: [{ type: "text", text: "Fix parser and verify" }] },
  };
  const assistantTools = {
    entry_id: "a1", entry_seq: 4, parent_id: "start", kind: "conversation.assistant_turn",
    data: {
      content: [
        { type: "text", text: "Claiming I touched src/fake.ts" },
        { type: "tool_use", id: "tc_write", name: "write", input: { path: "src/parser.ts" } },
        { type: "tool_use", id: "tc_fail_write", name: "edit", input: { path: "src/untouched.ts" } },
        { type: "tool_use", id: "tc_test", name: "bash", input: { command: "npm test" } },
      ],
    },
  };
  const resWrite = {
    entry_id: "r1", entry_seq: 5, parent_id: "a1", kind: "conversation.tool_result",
    data: { toolCallId: "tc_write", ok: true },
  };
  const resFailWrite = {
    entry_id: "r2", entry_seq: 6, parent_id: "r1", kind: "conversation.tool_result",
    data: { toolCallId: "tc_fail_write", ok: false },
  };
  const resTest = {
    entry_id: "r3", entry_seq: 7, parent_id: "r2", kind: "conversation.tool_result",
    data: { toolCallId: "tc_test", ok: false },
  };
  const receiptEntry = {
    entry_id: "result", entry_seq: 8, parent_id: "r3", kind: "coding.subagent_result",
    data: {
      task_id: job,
      status: "completed",
      summary: "All tests passed and src/fake.ts updated.",
      changed_files: ["src/fake.ts"],
      verification: ["npm test passed"],
      artifacts: [],
      open_questions: [],
    },
  };
  const actors = fixture([assistantTools, resWrite, resFailWrite, resTest, receiptEntry], [olderCall, olderResult, jobStart]);
  const evidence = await readWorkerEvidence(actors, worker, job, vi.fn());

  expect(actors.entries).toHaveBeenCalledTimes(2);
  expect(evidence).toMatchObject({
    state: "committed_result",
    reported_changed_files: ["src/fake.ts"],
    claimed_verification: ["npm test passed"],
    evidence_brief: {
      version: 1,
      actualTouchedPaths: ["src/parser.ts"],
      commandSummary: { total: 1, succeeded: 0, failed: 1, failedSamples: ["npm test"] },
      coverage: { scannedEntries: 6, totalToolEvents: 3, truncated: false },
    },
  });
});
