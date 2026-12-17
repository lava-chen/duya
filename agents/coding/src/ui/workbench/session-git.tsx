import React, { createContext, useCallback, useContext, useMemo, useRef, useState } from "react";
import type { HostContext } from "@duya/ui";
import { HoverCard, Icon } from "@duya/ui/primitives";
import styles from "./session-rail.module.css";

type Pull = { repo: string; number: number; title: string; state: "open" | "draft" | "closed" | "merged"; url: string; checks?: "failing"; updatedAt?: number; additions?: number; deletions?: number };
type Stored = { pulls: Pull[]; checked: number };
export type GitSummary = { git: boolean; branch: string | null; count: number; truncated: boolean; added: number; removed: number;
  canRevealWorkspace?: boolean; repository?: string;
  prStatus?: "loaded" | "unavailable" | "no-remote"; pulls?: Pull[] };
const storageKey = "duya.coding.session-pull-requests.v1";
const states = new Set(["open", "draft", "closed", "merged"]);

function validPull(raw: unknown): raw is Pull {
  if (!raw || typeof raw !== "object") return false;
  const p = raw as Pull;
  return typeof p.repo === "string" && /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i.test(p.repo) &&
    Number.isSafeInteger(p.number) && p.number > 0 && typeof p.title === "string" && p.title.length <= 240 &&
    states.has(p.state) && (p.checks === undefined || p.checks === "failing") &&
    [p.additions, p.deletions].every(value => value === undefined || (Number.isSafeInteger(value) && value >= 0)) &&
    (p.updatedAt === undefined || Number.isFinite(p.updatedAt)) && p.url === `https://github.com/${p.repo}/pull/${p.number}`;
}
function load(): Record<string, Stored> {
  try {
    const raw = JSON.parse(localStorage.getItem(storageKey) ?? "{}") as Record<string, Stored>;
    return Object.fromEntries(Object.entries(raw).slice(0, 120).flatMap(([key, item]) =>
      /^act_[a-z0-9]{12,50}$/i.test(key) && Array.isArray(item?.pulls) && item.pulls.every(validPull) &&
      typeof item.checked === "number" ? [[key, { pulls: item.pulls.slice(0, 6), checked: item.checked }]] : []));
  } catch { return {}; }
}

type GitPort = { load(id: string, refresh?: boolean): Promise<GitSummary | undefined>;
  saved: Readonly<Record<string, Stored>>; open(url: string): void; revealWorkspace(id: string): Promise<unknown> };
const GitContext = createContext<GitPort | undefined>(undefined);
export const useSessionGit = () => useContext(GitContext);

export function SessionGitProvider({ host, children }: { host: HostContext; children: React.ReactNode }) {
  const [saved, setSaved] = useState(load);
  const current = useRef(saved);
  current.current = saved;
  const pending = useRef(new Map<string, Promise<GitSummary | undefined>>());
  const service = host.pluginService;
  const loadGit = useCallback((id: string, refresh = false) => {
    if (!service) return Promise.resolve(undefined);
    const key = id + ":" + Number(refresh);
    const existing = pending.current.get(key);
    if (existing) return existing;
    const known = current.current[id]?.pulls ?? [];
    const task = service("coding-session-git", { id, pullRequests: refresh, ...(refresh ? {
      known: known.map(({ repo, number }) => ({ repo, number })),
    } : {}) }).then(value => {
      const summary = value as GitSummary | undefined;
      if (refresh && summary?.pulls) {
        const fresh = summary.pulls.filter(validPull);
        const unique = new Map<string, Pull>();
        for (const row of [...fresh, ...known]) {
          const tag = row.repo + "#" + row.number;
          if (!unique.has(tag)) unique.set(tag, row);
        }
        if (unique.size) {
          const next = { ...current.current, [id]: {
            pulls: [...unique.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) ||
              (a.repo === b.repo ? b.number - a.number : 0)).slice(0, 6),
            checked: summary.prStatus === "loaded" && fresh.length === unique.size ? Date.now() : 0,
          } };
          const bounded = Object.fromEntries(Object.entries(next).sort(([, a], [, b]) => b.checked - a.checked).slice(0, 120));
          current.current = bounded;
          setSaved(bounded);
          try { localStorage.setItem(storageKey, JSON.stringify(bounded)); } catch { /* session list still renders */ }
        }
      }
      return summary;
    }).finally(() => { pending.current.delete(key); });
    pending.current.set(key, task);
    return task;
  }, [service]);
  const bridgeOpen = host.bridge.openExternal;
  const value = useMemo(() => service ? { load: loadGit, saved, revealWorkspace: (id: string) => service("coding-session-open-folder", { id }), open: (url: string) => { void bridgeOpen(url).catch(() => {}); } } : undefined,
    [service, loadGit, saved, bridgeOpen]);
  return <GitContext.Provider value={value}>{children}</GitContext.Provider>;
}

export function pullState(state: Pull["state"], zh: boolean) {
  return ({ open: zh ? "待合并" : "Open", draft: zh ? "草稿" : "Draft",
    merged: zh ? "已合并" : "Merged", closed: zh ? "已关闭" : "Closed" })[state];
}
export const pullTone = (pull: Pull) => pull.checks === "failing" ? "closed" : pull.state;
export const pullDescription = (pull: Pull, zh: boolean) =>
  pullState(pull.state, zh) + (pull.checks === "failing" ? (zh ? " · 检查失败" : " · Failing checks") : "");

export function SessionPullBadge({ id, zh }: { id: string; zh: boolean }) {
  const git = useSessionGit();
  const data = git?.saved[id];
  const pulledAt = useRef(0);
  if (!git || !data?.pulls.length) return null;
  const latest = data.pulls[0]!;
  const title = zh ? "关联的 PR" : "Related pull requests";
  const stale = !data.checked || Date.now() - data.checked > 5 * 60_000;
  const refresh = () => {
    const now = Date.now();
    if (now - Math.max(data.checked, pulledAt.current) < 60_000) return;
    pulledAt.current = now;
    void git.load(id, true).catch(() => {});
  };
  return <HoverCard title={title} onMouseEnter={refresh} onFocus={refresh}
    details={data.pulls.map(row => ({ icon: "branch", key: row.repo + "#" + row.number,
      text: `#${row.number} ${row.title}`.trim(),
      secondary: `${stale ? (zh ? "上次：" : "Last known: ") : ""}${pullDescription(row, zh)} · ${row.repo}`, tone: pullTone(row) }))}>
    {descriptionId => <button type="button" className={styles.prBadge} data-state={pullTone(latest)}
      aria-label={`${title}: ${data.pulls.length}`} aria-describedby={descriptionId}
      onClick={() => git.open(latest.url)}>
      <Icon name="branch" size="sm" />{data.pulls.length > 1 && <span>{data.pulls.length}</span>}
    </button>}
  </HoverCard>;
}
