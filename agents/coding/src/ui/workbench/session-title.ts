import { useEffect, useMemo, useRef, useState } from "react";
import type { SessionProjection } from "../../presentation/projection";
import type { CodingSessionSummary, ReadSession } from "../extensions/types";
import { titleFromUserContent } from "./title-from-content";

function fromHistory(entries: SessionProjection["entries"] | undefined): string | undefined {
  for (const entry of entries ?? []) {
    if (entry.kind !== "conversation.user_msg") continue;
    const data = entry.data;
    if (!data || typeof data !== "object" || Array.isArray(data) || !Array.isArray(data.content)) continue;
    const title = titleFromUserContent(data.content);
    if (title) return title;
  }
}

export function useSessionTitles(
  sessions: readonly CodingSessionSummary[], projection: SessionProjection | null, readSession?: ReadSession,
): readonly CodingSessionSummary[] {
  const [titles, setTitles] = useState<Record<string, string>>({});
  const attempted = useRef(new Map<string, number>());
  const pending = useRef(new Set<string>());
  const entries = projection?.entries;
  const activeTitle = useMemo(() => fromHistory(entries), [entries]);
  const activeId = projection?.actorId;

  useEffect(() => {
    if (activeId && activeTitle) setTitles(prev => prev[activeId] ? prev : { ...prev, [activeId]: activeTitle });
  }, [activeId, activeTitle]);

  useEffect(() => {
    if (!readSession) return;
    let stopped = false;
    const candidates = sessions.filter(row => !row.parentActorId && !row.title && !titles[row.actorId]
      && row.cpSeq > 0 && row.actorId !== activeId);
    const worker = async () => {
      while (!stopped && candidates.length) {
        const row = candidates.shift()!;
        if (pending.current.has(row.actorId) || attempted.current.get(row.actorId) === row.cpSeq) continue;
        pending.current.add(row.actorId);
        try {
          const handle = await readSession(row.actorId);
          try {
            const title = fromHistory(handle.store.getSnapshot().entries);
            attempted.current.set(row.actorId, row.cpSeq);
            if (title) setTitles(prev => prev[row.actorId] ? prev : { ...prev, [row.actorId]: title });
          } finally {
            await handle.close();
          }
        } catch {
          // Titles are optional: a failed preview must not block the session list.
          attempted.current.set(row.actorId, row.cpSeq);
        } finally {
          pending.current.delete(row.actorId);
        }
      }
    };
    void Promise.all([worker(), worker()]);
    return () => { stopped = true; };
  }, [sessions, titles, readSession, activeId]);

  return sessions.map(row => {
    const title = row.title?.trim() || titles[row.actorId] || (row.actorId === activeId ? activeTitle : undefined);
    return title ? { ...row, title } : row;
  });
}
