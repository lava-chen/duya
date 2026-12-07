import type { StateEntryRecord } from "@duya-ai/protocol";

const statuses = ["running", "succeeded", "failed", "timed_out", "cancelled", "unknown"] as const;
type BashJobStatus = (typeof statuses)[number];

interface CodingTuiBashJob {
  readonly jobId: string;
  readonly status: BashJobStatus;
  readonly detached: boolean | undefined;
}

/** A job is governed by its latest durable projection, never by an earlier "running" entry. */
export function getCodingTuiBashJobs(
  entries: ReadonlyArray<StateEntryRecord>,
  actorId: string,
): CodingTuiBashJob[] {
  const latest = new Map<string, { seq: number; job: CodingTuiBashJob }>();
  for (const entry of entries) {
    if (entry.actor_id !== actorId || entry.kind !== "coding.inbox.item") continue;
    if (typeof entry.data !== "object" || !entry.data || Array.isArray(entry.data)) continue;
    const { id, source, status, jobId, detached } = entry.data;
    if (source !== "bash" || typeof jobId !== "string" || !jobId || id !== `bash:${jobId}`) continue;
    if (latest.has(jobId) && latest.get(jobId)!.seq >= entry.entry_seq) continue;
    // Fail safely if a later projection uses a status this TUI cannot interpret.
    const jobStatus = statuses.find((candidate) => candidate === status) ?? "unknown";
    latest.set(jobId, {
      seq: entry.entry_seq,
      job: { jobId, status: jobStatus, detached: typeof detached === "boolean" ? detached : undefined },
    });
  }
  return [...latest.values()].sort((a, b) => b.seq - a.seq).map(({ job }) => job);
}
