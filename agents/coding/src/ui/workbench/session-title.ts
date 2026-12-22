import { createContext, useEffect, useMemo, useRef, useState } from "react";
import type { HostContext } from "@duya/ui";
import type { SessionProjection } from "../../presentation/projection";
import type { CodingSessionSummary, ReadSession } from "../extensions/types";
import { titleFromUserContent } from "./title-from-content";

export const CodingTitles = createContext<{
  request: NonNullable<HostContext["pluginService"]>;
  revision: number;
  changed(): void;
  previewTitle?: (actorId: string) => Promise<string | undefined>;
} | undefined>(undefined);

const MAX_CACHE_ENTRIES = 2048;
// Module-level caches keep sidebar titles instant across CodingView remounts.
const savedTitleCache = new Map<string, string>();
const derivedTitleCache = new Map<string, { cpSeq: number; title: string }>();

function setBounded<V>(map: Map<string, V>, key: string, value: V): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function readCachedSaved(ids: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const id of ids) {
    const title = savedTitleCache.get(id);
    if (title) out[id] = title;
  }
  return out;
}

function readCachedDerived(sessions: readonly CodingSessionSummary[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const row of sessions) {
    if (row.parentActorId) continue;
    const cached = derivedTitleCache.get(row.actorId);
    if (cached && cached.cpSeq === row.cpSeq) out[row.actorId] = cached.title;
  }
  return out;
}

export function fromHistory(entries: readonly SessionProjection["entries"][number][] | undefined): string | undefined {
  for (const entry of entries ?? []) {
    if (entry.kind !== "conversation.user_msg") continue;
    const data = entry.data;
    if (!data || typeof data !== "object" || Array.isArray(data) || !Array.isArray(data.content)) continue;
    const title = titleFromUserContent(data.content);
    if (title) return title;
  }
}

export const titleFromEntries = fromHistory;

export function useSessionTitles(
  sessions: readonly CodingSessionSummary[], projection: SessionProjection | null, readSession?: ReadSession,
  hostTitles?: React.ContextType<typeof CodingTitles>,
): readonly CodingSessionSummary[] {
  const request = hostTitles?.request;
  const revision = hostTitles?.revision;
  const previewTitle = hostTitles?.previewTitle;
  // Only share module caches when wired to a host title service so isolated tests stay fresh.
  const useCache = Boolean(request || previewTitle);
  const roots = JSON.stringify(sessions.filter(row => !row.parentActorId).map(row => row.actorId).sort());
  const currentSavedKey = request ? `${roots}\0${revision ?? 0}` : "__none__";

  const [titles, setTitles] = useState<Record<string, string>>(() => useCache ? readCachedDerived(sessions) : {});
  const [saved, setSaved] = useState<Record<string, string>>(() => request ? readCachedSaved(JSON.parse(roots) as string[]) : {});
  const [savedLoadedKey, setSavedLoadedKey] = useState<string>(() => request ? "" : "__none__");
  const attempted = useRef(new Map<string, number>());
  const pending = useRef(new Set<string>());
  const entries = projection?.entries;
  const activeTitle = useMemo(() => fromHistory(entries), [entries]);
  const activeId = projection?.actorId;
  const activeCpSeq = activeId ? sessions.find(row => row.actorId === activeId)?.cpSeq : undefined;

  useEffect(() => {
    if (!request) { setSaved({}); setSavedLoadedKey("__none__"); return; }
    let live = true;
    const ids = JSON.parse(roots) as string[];
    void (async () => {
      try {
        const next: Record<string, string> = {};
        for (let i = 0; live && i < ids.length; i += 256) {
          const result = await request("coding-title-list", ids.slice(i, i + 256)) as Record<string, string>;
          Object.assign(next, result);
        }
        if (live) {
          // Reconcile cache for all requested IDs so renames and deletes propagate accurately.
          for (const id of ids) {
            const title = next[id];
            if (title) setBounded(savedTitleCache, id, title);
            else savedTitleCache.delete(id);
          }
          setSaved(next);
        }
      } catch {
        // Preserve cached titles on transient failures; still unblock fallback below.
      } finally {
        if (live) setSavedLoadedKey(currentSavedKey);
      }
    })();
    return () => { live = false; };
  }, [request, roots, revision, currentSavedKey]);

  useEffect(() => {
    if (!activeId || !activeTitle) return;
    if (useCache && activeCpSeq && activeCpSeq > 0) {
      setBounded(derivedTitleCache, activeId, { cpSeq: activeCpSeq, title: activeTitle });
    }
    setTitles(prev => prev[activeId] ? prev : { ...prev, [activeId]: activeTitle });
  }, [activeId, activeTitle, activeCpSeq, useCache]);

  useEffect(() => {
    if (!previewTitle && !readSession) return;
    // Wait for saved host titles before triggering fallback previews to avoid wasted reads.
    if (request && savedLoadedKey !== currentSavedKey) return;
    let stopped = false;
    const candidates = sessions.filter(row => {
      if (row.parentActorId || row.title || saved[row.actorId] || titles[row.actorId]) return false;
      if (request && savedTitleCache.has(row.actorId)) return false;
      return row.cpSeq > 0 && row.actorId !== activeId;
    });
    if (!candidates.length) return;
    const worker = async () => {
      while (!stopped && candidates.length) {
        const row = candidates.shift()!;
        if (useCache) {
          const cached = derivedTitleCache.get(row.actorId);
          if (cached && cached.cpSeq === row.cpSeq) {
            attempted.current.set(row.actorId, row.cpSeq);
            setTitles(prev => prev[row.actorId] === cached.title ? prev : { ...prev, [row.actorId]: cached.title });
            continue;
          }
        }
        if (pending.current.has(row.actorId) || attempted.current.get(row.actorId) === row.cpSeq) continue;
        pending.current.add(row.actorId);
        try {
          let title: string | undefined;
          if (previewTitle) {
            title = await previewTitle(row.actorId);
          } else if (readSession) {
            const handle = await readSession(row.actorId);
            try {
              title = fromHistory(handle.store.getSnapshot().entries);
            } finally {
              await handle.close();
            }
          }
          attempted.current.set(row.actorId, row.cpSeq);
          if (title) {
            if (useCache) setBounded(derivedTitleCache, row.actorId, { cpSeq: row.cpSeq, title });
            setTitles(prev => prev[row.actorId] ? prev : { ...prev, [row.actorId]: title });
          }
        } catch {
          // Titles are optional: a failed preview must not block the session list.
          attempted.current.set(row.actorId, row.cpSeq);
        } finally {
          pending.current.delete(row.actorId);
        }
      }
    };
    const concurrency = previewTitle ? 4 : 2;
    void Promise.all(Array.from({ length: Math.min(concurrency, candidates.length) }, worker));
    return () => { stopped = true; };
  }, [sessions, titles, saved, readSession, previewTitle, request, savedLoadedKey, currentSavedKey, activeId, useCache]);

  return sessions.map(row => {
    const cached = useCache ? derivedTitleCache.get(row.actorId) : undefined;
    const title = saved[row.actorId]
      || (request ? savedTitleCache.get(row.actorId) : undefined)
      || row.title?.trim()
      || titles[row.actorId]
      || (cached && cached.cpSeq === row.cpSeq ? cached.title : undefined)
      || (row.actorId === activeId ? activeTitle : undefined);
    return title ? { ...row, title } : row;
  });
}
