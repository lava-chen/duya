import { useLayoutEffect, useMemo, useRef } from "react";
import type { SessionSummary } from "@duya/plugin/session";
import type { SessionProjection } from "../../presentation/projection";

export function visibleSessionTitle(title: string | null | undefined, projection: SessionProjection | null): string {
  return title?.trim() || titleFromEntries(projection?.entries);
}

function titleFromEntries(entries: SessionProjection["entries"] | undefined): string {
  for (const entry of entries ?? []) {
    if (entry.kind !== "conversation.user_msg") continue;
    const data = entry.data;
    if (!data || typeof data !== "object" || Array.isArray(data) || !Array.isArray(data.content)) continue;
    for (const part of data.content) {
      if (!part || typeof part !== "object" || Array.isArray(part) || part.type !== "text" || typeof part.text !== "string") continue;
      const line = part.text.trim().split(/\r?\n/, 1)[0];
      if (line) return line.length > 96 ? line.slice(0, 95) + "…" : line;
    }
  }

  return "";
}

/** Keep titles learned from loaded history independent of which session is focused. */
export function useSessionTitles(sessions: readonly SessionSummary[], projection: SessionProjection | null) {
  const remembered = useRef(new Map<string, string>());
  const actorId = projection?.actorId;
  const entries = projection?.entries;
  const derived = useMemo(() => titleFromEntries(entries), [entries]);
  useLayoutEffect(() => {
    if (actorId && derived && !remembered.current.has(actorId)) remembered.current.set(actorId, derived);
  }, [actorId, derived]);

  return useMemo(() => sessions.map(session => {
    if (session.title?.trim()) return session;
    const title = remembered.current.get(session.actorId) || (session.actorId === actorId ? derived : "");
    return title ? { ...session, title } : session;
  }), [sessions, actorId, derived]);
}
