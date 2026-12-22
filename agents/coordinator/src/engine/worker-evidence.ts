import type { StateEntryRecord } from "@duya-ai/protocol";
import { maxArtifactChecks, validArtifactPath } from "../artifact-evidence.js";
import type { HarnessActors } from "@duya-ai/harness-sdk";
import { assembleWorkerEvidenceBrief } from "./evidence-brief.js";
import { object, type ProjectAgent } from "./project-store.js";

const maxPages = 3;
const pageSize = 100;
const statuses = new Set(["completed", "failed", "cancelled", "budget_exhausted"]);
const strings = (input: unknown, maxItems = 12, maxChars = 160) => Array.isArray(input) ? input.slice(0, maxItems)
  .filter((value): value is string => typeof value === "string" && value.length <= maxChars) : [];

function artifactPath(worker: ProjectAgent, value: string) {
  const root = worker.worktree ?? worker.workspaceScope;
  // Cleanup deletes worktree; never reinterpret its receipt against the project root.
  if (worker.worktreeCleaned || !root) return;
  const relative = value.startsWith("/workspace/") ? value.slice("/workspace/".length) : value;
  // Interpret lexical paths in the child's workspace only. Kernel /fs
  // enforces the parent authority when resolving paths.
  const path = `${root}/${relative}`;
  return validArtifactPath(path) ? path : undefined;
}

export async function readWorkerEvidence(
  actors: Pick<HarnessActors, "entries">,
  worker: ProjectAgent,
  jobId: string,
  probe: (path: string) => Promise<unknown>,
) {
  const identity = { actor_id: worker.id, job_id: jobId };
  const trackedJob = worker.jobs?.[jobId];
  const isActive = worker.activeJobIds?.includes(jobId) === true;
  if ((trackedJob && trackedJob.jobId !== jobId) || (worker.lastJobId !== jobId && !trackedJob && !isActive)) {
    return { ...identity, state: "stale_job" as const, current_job_id: worker.lastJobId ?? null };
  }
  let head: string | null = null;
  let receipt: { entryId: string; data: Record<string, unknown> } | undefined;
  let goal: string | undefined;
  const collectedPages: StateEntryRecord[][] = [];
  for (let page = 0; page < maxPages; page++) {
    const { entries } = await actors.entries({ actor_id: worker.id, head_entry_id: head, after_seq: null, limit: pageSize });
    // Reuse already-fetched pages for the evidence brief instead of issuing extra RPCs.
    collectedPages.push(entries);
    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index]!;
      const data = object(entry.data);
      if (!receipt && entry.kind === "coding.subagent_result" && data.task_id === jobId &&
        typeof data.summary === "string" && typeof data.status === "string" && statuses.has(data.status)) {
        receipt = { entryId: entry.entry_id, data };
      }
      if (entry.kind === "conversation.user_msg" && data.delegationTaskId === jobId) {
        goal = (Array.isArray(data.content) ? data.content : []).flatMap(block => {
          const row = object(block);
          return row.type === "text" && typeof row.text === "string" ? [row.text] : [];
        }).join("\n").slice(0, 4_000);
        break;
      }
    }
    const parent = entries[0]?.parent_id;
    if (goal !== undefined || !parent || parent === head) break;
    head = parent;
  }
  if (!receipt) return { ...identity, state: "no_committed_result_in_read_window" as const };
  const claims = [...new Set(strings(receipt.data.artifacts, 20, 250))];
  const artifactChecks = [];
  for (const claimedPath of claims.slice(0, maxArtifactChecks)) {
    const path = artifactPath(worker, claimedPath);
    if (receipt.data.status !== "completed" || !path) {
      artifactChecks.push({ claimed_path: claimedPath, state: "not_checked" });
      continue;
    }
    const value = object(await probe(path));
    artifactChecks.push({ claimed_path: claimedPath, path, state: value.exists === false ? "missing_now"
      : value.exists === true && value.kind === "file" ? "present_now"
        : value.exists === true ? "not_a_regular_file" : "not_checked" });
  }
  if (trackedJob && trackedJob.status === "reported") {
    trackedJob.status = receipt.data.status === "completed" ? "verified"
      : receipt.data.status === "cancelled" ? "cancelled" : "failed";
    trackedJob.updatedAtMs = Date.now();
  }
  if (trackedJob && (trackedJob.status === "verified" || trackedJob.status === "closed") && !worker.worktreeCleaned) {
    const root = worker.worktree ?? worker.workspaceScope;
    const paths = [...new Set(artifactChecks.flatMap(check =>
      check.state === "present_now" && check.path ? [check.path] : []))];
    if (root && paths.length && receipt.entryId) {
      trackedJob.artifactEvidence = { actorId: worker.id, jobId, receiptEntryId: receipt.entryId, root, paths };
    } else {
      delete trackedJob.artifactEvidence;
    }
  }
  const collectedEntries = collectedPages.reverse().flat();
  const evidenceBrief = assembleWorkerEvidenceBrief(collectedEntries, jobId);
  return {
    ...identity, state: "committed_result" as const, worker_status: receipt.data.status,
    receipt_entry_id: receipt.entryId, goal: goal ?? null,
    ...(trackedJob ? {
      tracked_goal: trackedJob.goal,
      done_when: trackedJob.doneWhen ?? [],
      user_words: trackedJob.userWords ?? null,
      job_status: trackedJob.status,
      review_job_id: trackedJob.reviewJobId ?? null,
      review_verdict: trackedJob.reviewVerdict ?? null,
    } : {}),
    summary: (receipt.data.summary as string).slice(0, 4_000),
    reported_changed_files: strings(receipt.data.changed_files),
    claimed_verification: strings(receipt.data.verification),
    open_questions: strings(receipt.data.open_questions),
    artifact_checks: artifactChecks, omitted_artifact_checks: Math.max(0, claims.length - maxArtifactChecks),
    evidence_brief: evidenceBrief,
    check_scope: "Artifact checks show current existence only. They do not establish authorship, contents, test execution, or acceptance.",
  };
}
