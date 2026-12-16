import type { CodingInboxItem } from "../../../protocol";
import type { SessionProjection } from "../../../presentation/projection";

const INBOX_KIND = "coding.inbox.item";
const STATUS = ["running", "succeeded", "failed", "cancelled", "unknown", "timed_out"] as const;
export type Status = CodingInboxItem["status"];
export type InboxItem = Omit<CodingInboxItem, "kind">;
const enStatus: Record<Status, string> = { running: "Running", succeeded: "Succeeded", failed: "Failed", cancelled: "Cancelled", unknown: "Unknown", timed_out: "Timed out" };
const zhStatus: Record<Status, string> = { running: "运行中", succeeded: "已完成", failed: "失败", cancelled: "已取消", unknown: "状态未知", timed_out: "已超时" };
export const inboxStatusLabel = (status: Status, zh: boolean) => (zh ? zhStatus : enStatus)[status];


export function inboxItems(projection: SessionProjection | null): InboxItem[] {
  if (!projection) return [];
  const items = new Map<string, InboxItem>();
  for (const entry of projection.entries) {
    if (entry.kind !== INBOX_KIND || entry.actor_id !== projection.actorId) continue;
    const data = entry.data as Partial<InboxItem> & { kind?: string } | null;
    if (data?.kind !== INBOX_KIND || typeof data.id !== "string" || !data.id || typeof data.label !== "string"
      || (data.source !== "bash" && data.source !== "subagent") || !STATUS.includes(data.status as Status)
      || typeof data.atMs !== "number" || !Number.isFinite(data.atMs) || Math.abs(data.atMs) > 8.64e15) continue;
    const previous = items.get(data.id);
    if (previous && previous.status !== "running" && data.status === "running") {
      if (!previous.command && typeof data.command === "string") items.set(data.id, { ...previous, command: data.command });
      continue;
    }
    items.set(data.id, { id: data.id, label: data.label, source: data.source, status: data.status as Status,
      atMs: data.atMs, command: typeof data.command === "string" ? data.command : previous?.command,
      durationMs: typeof data.durationMs === "number" && Number.isFinite(data.durationMs) && data.durationMs >= 0 ? data.durationMs : undefined,
      jobId: typeof data.jobId === "string" ? data.jobId : previous?.jobId,
      detached: typeof data.detached === "boolean" ? data.detached : previous?.detached,
      detail: typeof data.detail === "string" ? data.detail : undefined });
  }
  const sessionEnded = projection.status === "TERMINATED" || projection.status === "FAILED";
  return [...items.values()]
    .map(item => sessionEnded && item.status === "running" ? { ...item, status: "unknown" as const } : item)
    .sort((a, b) => b.atMs - a.atMs);
}

export function processJobId(item: InboxItem): string | undefined {
  if (item.source !== "bash") return;
  return item.jobId || (item.id.startsWith("bash:") ? item.id.slice(5) || undefined : undefined);
}
