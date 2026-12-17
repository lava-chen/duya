import { createContext, useEffect, useMemo, useRef, useState } from "react";
import type { HostContext } from "@duya/ui";
import type { SessionProjection } from "../../presentation/projection";
import type { CodingSessionSummary, ReadSession } from "../extensions/types";
import { titleFromUserContent } from "./title-from-content";

export const CodingTitles = createContext<{
  request: NonNullable<HostContext["pluginService"]>;
  revision: number;
  changed(): void;
} | undefined>(undefined);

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
  hostTitles?: React.ContextType<typeof CodingTitles>,
): readonly CodingSessionSummary[] {
  const [titles, setTitles] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState<Record<string, string>>({});
  const attempted = useRef(new Map<string, number>());
  const pending = useRef(new Set<string>());
  const entries = projection?.entries;
  const activeTitle = useMemo(() => fromHistory(entries), [entries]);
  const activeId = projection?.actorId;
  const roots = JSON.stringify(sessions.filter(row => !row.parentActorId).map(row => row.actorId).sort());
  const request = hostTitles?.request;
  const revision = hostTitles?.revision;

  useEffect(() => {
    if (!request) { setSaved({}); return; }
    let live = true;
    const ids = JSON.parse(roots) as string[];
    void (async () => {
      const titles: Record<string, string> = {};
      for (let i = 0; live && i < ids.length; i += 256) {
        const result = await request("coding-title-list", ids.slice(i, i + 256)) as Record<string, string>;
        Object.assign(titles, result);
      }
      if (live) setSaved(titles);
    })().catch(() => {});
    return () => { live = false; };
  }, [request, roots, revision]);

  useEffect(() => {
    if (activeId && activeTitle) setTitles(prev => prev[activeId] ? prev : { ...prev, [activeId]: activeTitle });
  }, [activeId, activeTitle]);

  useEffect(() => {
    if (!readSession) return;
    let stopped = false;
    const candidates = sessions.filter(row => !row.parentActorId && !row.title && !saved[row.actorId] && !titles[row.actorId]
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
  }, [sessions, titles, saved, readSession, activeId]);

  return sessions.map(row => {
    const title = saved[row.actorId] || row.title?.trim() || titles[row.actorId] || (row.actorId === activeId ? activeTitle : undefined);
    return title ? { ...row, title } : row;
  });
}
