import type { Project, ProjectAgent } from "./project-store.js";

const WORKSPACE_ROOT = "/workspace";

export type WorktreeOwnershipConflict = {
  agentId: string;
  label: string;
  requestedPath: string;
  existingPath: string;
};

export type ReusableIdleWorker = {
  id: string;
  label: string;
  status: string;
  worktree?: string;
  workspaceScope?: string;
};

export type ContextDocHandoff = {
  block: string;
  includedPaths: string[];
  missingPaths: string[];
  truncated: boolean;
};

/**
 * Normalizes a candidate ownership path into a canonical POSIX path rooted
 * under `/workspace` when relative. Throws on empty input, NUL bytes, or `..`
 * traversal segments so callers cannot bypass overlap detection via aliases.
 */
export function normalizeOwnedPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Owned path must not be empty.");
  }
  if (trimmed.includes("\0")) {
    throw new Error("Owned path must not contain NUL bytes.");
  }

  const isAbsolute = trimmed.startsWith("/");
  const rawSegments = trimmed.split("/");
  if (rawSegments.includes("..")) {
    throw new Error(`Owned path must not contain traversal segments: ${trimmed}`);
  }

  const segments = rawSegments.filter((seg) => seg.length > 0 && seg !== ".");
  if (isAbsolute) {
    return segments.length === 0 ? "/" : `/${segments.join("/")}`;
  }
  return segments.length === 0 ? WORKSPACE_ROOT : `${WORKSPACE_ROOT}/${segments.join("/")}`;
}

function tryNormalizeOwnedPath(raw: string): string | undefined {
  try {
    return normalizeOwnedPath(raw);
  } catch {
    return undefined;
  }
}

function pathsOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  if (a === "/" || b === "/") return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function hasActiveOrPendingWorktree(agent: ProjectAgent): boolean {
  if (agent.status === "ACTIVE") return true;
  return Boolean(agent.worktree && !agent.worktreeCleaned && !agent.worktreeApplied);
}

/**
 * Detects exact or directory-prefix ownership overlaps (in either direction,
 * respecting `/` segment boundaries) between `candidatePaths` and any active
 * or unapplied/uncleaned-worktree non-archived agent.
 */
export function detectWorktreePathOverlaps(
  agents: readonly (ProjectAgent & { ownedPaths?: readonly string[] })[],
  candidatePaths: readonly string[],
  excludeAgentId?: string,
): WorktreeOwnershipConflict[] {
  const normalizedCandidates: string[] = [];
  const seenCandidates = new Set<string>();
  for (const raw of candidatePaths) {
    const normalized = tryNormalizeOwnedPath(raw);
    if (!normalized || seenCandidates.has(normalized)) continue;
    seenCandidates.add(normalized);
    normalizedCandidates.push(normalized);
  }
  if (normalizedCandidates.length === 0) return [];

  const conflicts: WorktreeOwnershipConflict[] = [];
  const seenConflicts = new Set<string>();

  for (const agent of agents) {
    if (agent.archived) continue;
    if (excludeAgentId !== undefined && agent.id === excludeAgentId) continue;
    if (!hasActiveOrPendingWorktree(agent)) continue;

    const existingPaths: string[] = [];
    const seenExisting = new Set<string>();
    for (const raw of [...(agent.ownedPaths ?? []), ...(agent.changedFiles ?? [])]) {
      const normalized = tryNormalizeOwnedPath(raw);
      if (!normalized || seenExisting.has(normalized)) continue;
      seenExisting.add(normalized);
      existingPaths.push(normalized);
    }

    for (const requestedPath of normalizedCandidates) {
      for (const existingPath of existingPaths) {
        if (!pathsOverlap(requestedPath, existingPath)) continue;
        const key = `${agent.id}\0${requestedPath}\0${existingPath}`;
        if (seenConflicts.has(key)) continue;
        seenConflicts.add(key);
        conflicts.push({
          agentId: agent.id,
          label: agent.label,
          requestedPath,
          existingPath,
        });
      }
    }
  }

  return conflicts;
}

/**
 * Finds non-archived idle workers (`PARKED` or `READY`) eligible for reuse.
 * `worktree` scope requires an uncleaned worktree; `read_only` accepts any
 * idle worker and sorts exact `workspaceScope` matches ahead of others.
 */
export function findReusableIdleWorkers(
  agents: readonly ProjectAgent[],
  options: { scope?: "read_only" | "worktree"; workspaceScope?: string } = {},
): ReusableIdleWorker[] {
  const eligible = agents.filter((agent) => {
    if (agent.archived) return false;
    if (agent.mode !== "worker") return false;
    if (agent.status !== "PARKED" && agent.status !== "READY") return false;
    if (options.scope === "worktree") {
      return Boolean(agent.worktree && !agent.worktreeCleaned);
    }
    return true;
  });

  if (options.workspaceScope !== undefined) {
    const preferred = options.workspaceScope;
    // Rely on ES2019 stable sort to preserve original ordering within each tier.
    eligible.sort((a, b) => {
      const aMatch = a.workspaceScope === preferred ? 0 : 1;
      const bMatch = b.workspaceScope === preferred ? 0 : 1;
      return aMatch - bMatch;
    });
  }

  return eligible.map((agent) => {
    const entry: ReusableIdleWorker = {
      id: agent.id,
      label: agent.label,
      status: agent.status,
    };
    if (agent.worktree !== undefined) entry.worktree = agent.worktree;
    if (agent.workspaceScope !== undefined) entry.workspaceScope = agent.workspaceScope;
    return entry;
  });
}

function escapeHandoffClosingTag(content: string): string {
  // Neutralize closing wrapper tags so document bodies cannot break out of the handoff block.
  return content.replace(/<\/handoff_documents\s*>/gi, "&lt;/handoff_documents&gt;");
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("\"", "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/**
 * Packs requested project documents into a bounded `<handoff_documents>` block
 * for worker delegation handoffs, deduplicating paths in request order.
 */
export function buildContextDocHandoff(
  project: Pick<Project, "documents">,
  docPaths: readonly string[],
  maxTotalChars = 6_000,
): ContextDocHandoff {
  const byPath = new Map(project.documents.map((doc) => [doc.path, doc]));
  const seen = new Set<string>();
  const found: Array<{ path: string; content: string }> = [];
  const missingPaths: string[] = [];

  for (const path of docPaths) {
    if (seen.has(path)) continue;
    seen.add(path);
    const doc = byPath.get(path);
    if (!doc) {
      missingPaths.push(path);
      continue;
    }
    found.push({ path: doc.path, content: doc.content });
  }

  const budget = Math.max(0, maxTotalChars);
  let usedChars = 0;
  let truncated = false;
  const includedPaths: string[] = [];
  const sections: string[] = [];

  for (const doc of found) {
    const remaining = budget - usedChars;
    if (remaining <= 0) {
      truncated = true;
      break;
    }

    const escaped = escapeHandoffClosingTag(doc.content);
    let body = escaped;
    if (escaped.length > remaining) {
      body = escaped.slice(0, remaining);
      truncated = true;
    }

    usedChars += body.length;
    includedPaths.push(doc.path);
    sections.push(`<document path="${escapeXmlAttr(doc.path)}">\n${body}\n</document>`);
  }

  const block = sections.length === 0
    ? ""
    : `<handoff_documents>\n${sections.join("\n")}\n</handoff_documents>`;

  return { block, includedPaths, missingPaths, truncated };
}
