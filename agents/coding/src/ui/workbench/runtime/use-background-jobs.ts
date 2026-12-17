import { useEffect, useMemo, useState } from "react";
import type { SessionProjection } from "../../../presentation/projection";
import type { ProcessJobSession } from "../../extensions/types";
import { inboxItems, processJobId } from "./inbox-items";

export function useBackgroundJobs(projection: SessionProjection, session?: ProcessJobSession) {
  const { actorId, entries, status } = projection;
  const jobs = useMemo(() => inboxItems(projection).filter(item => item.source === "bash"), [actorId, entries, status]);
  const port = session?.actorId === actorId ? session.processJobs : undefined;
  const candidates = useMemo(() => jobs.filter(item => item.detached !== true && processJobId(item))
    .sort((a, b) => Number(b.status === "running") - Number(a.status === "running")).slice(0, 8), [jobs]);
  const [verified, setVerified] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    if (!port || candidates.length === 0) return;
    let active = true;
    let reading = false;
    const refresh = async (runningOnly: boolean) => {
      if (reading || document.hidden) return;
      reading = true;
      try {
        const checks = await Promise.all(candidates.filter(item => !runningOnly || item.status === "running")
          .map(async item => {
            try {
              // Query only ownership-scoped metadata; don't fetch log chunks for the summary.
              const value = await port.read(processJobId(item)!, Number.MAX_SAFE_INTEGER);
              return value.detached ? item.id : undefined;
            } catch { return undefined; }
          }));
        if (active) setVerified(previous => {
          const updated = new Set(candidates.filter(item => previous.has(item.id)).map(item => item.id));
          for (const id of checks) if (id) updated.add(id);
          return updated.size === previous.size && [...updated].every(id => previous.has(id)) ? previous : updated;
        });
      } finally { reading = false; }
    };
    void refresh(false);
    const timer = candidates.some(item => item.status === "running") ? setInterval(() => void refresh(true), 5_000) : undefined;
    return () => { active = false; clearInterval(timer); };
  }, [port, candidates]);
  return jobs.filter(item => item.detached === true || (port && verified.has(item.id)))
    .sort((a, b) => Number(b.status === "running") - Number(a.status === "running"));
}
