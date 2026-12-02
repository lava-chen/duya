// Shared Git IPC types for the Code Review workspace.
// This file is the single source of truth consumed by
// apps/desktop/src/main/ipc/git-handlers.ts, apps/desktop/src/preload/index.ts,
// and the renderer wrapper apps/desktop/src/renderer/lib/git-ipc.ts (which
// re-exports these types).
//
// It is deliberately import-free so that last hop stays a type-only edge:
// nothing here can pull main-process code into the renderer bundle. This
// header previously claimed the renderer "cannot import from the Electron
// side" — true of runtime code, false of types, and `src/global.d.ts`
// had been importing `ElectronAPI` from the preload bridge all along.

export interface GitStatusFileChange {
  path: string;
  additions: number;
  removals: number;
}

export interface GitStatusTotals {
  additions: number;
  removals: number;
  fileCount: number;
}

export interface GitStatusResult {
  isGitRepo: boolean;
  fileChanges?: GitStatusFileChange[];
  totals?: GitStatusTotals;
}

export type GitReviewFileStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked';

export interface GitReviewFile extends GitStatusFileChange {
  status: GitReviewFileStatus;
  oldPath?: string;
}

export interface GitReviewResult {
  isGitRepo: boolean;
  branch?: string;
  baseRef?: string;
  files?: GitReviewFile[];
  totals?: GitStatusTotals;
  /** Preloaded full diff (scoped review returns it inline). */
  patch?: string;
  truncated?: boolean;
  binary?: boolean;
}

export interface GitReviewDiffResult {
  isGitRepo: boolean;
  path?: string;
  patch?: string;
  binary?: boolean;
  truncated?: boolean;
  error?: string;
}

export interface GitReviewFullDiffResult {
  isGitRepo: boolean;
  patch?: string;
  binary?: boolean;
  truncated?: boolean;
  error?: string;
}

export interface GitTurnReview {
  id: string;
  sessionId: string;
  turnId: string;
  workingDirectory: string;
  files: GitReviewFile[];
  totals: GitStatusTotals;
  patch: string;
  binary: boolean;
  truncated: boolean;
  capturedAt: number;
}

export interface GitLatestTurnReviewResult {
  isGitRepo: boolean;
  review?: GitTurnReview;
  error?: string;
}

// 鈹€鈹€ Turn history (plan 308 Phase 2) 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

/** Summary of one persisted turn review (no patch/files payload). */
export interface GitTurnHistoryEntry {
  id: string;
  turnId: string;
  additions: number;
  removals: number;
  fileCount: number;
  capturedAt: number;
}

export interface GitTurnHistoryResult {
  isGitRepo: boolean;
  turns?: GitTurnHistoryEntry[];
  error?: string;
}

// 鈹€鈹€ Scoped review (plan 227) 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

export type ReviewScopeType = 'uncommitted' | 'unstaged' | 'staged' | 'commit' | 'branch' | 'commit-pair';

export interface ReviewScopeParams {
  type: ReviewScopeType;
  /** For 'commit' scope: the older commit hash. */
  commitFrom?: string;
  /** For 'commit' scope: the newer commit hash. */
  commitTo?: string;
}

export interface GitCommitInfo {
  hash: string;
  subject: string;
  shortHash?: string;
  body?: string;
  author?: string;
  authorEmail?: string;
  authorDate?: string;
  parents?: string[];
  refs?: string[];
  isMerge?: boolean;
}

export interface GitListCommitsResult {
  commits: GitCommitInfo[];
}

/** One branch reference — local or remote. `current` is only present for the
 *  active local branch; `remote` is only present for remote-tracking refs. */
export interface GitBranchRef {
  name: string;
  head: string;
  /** Only set for the currently-checked-out local branch. */
  current?: boolean;
  /** Only set for remote-tracking refs; the remote's name (e.g. "origin"). */
  remote?: string;
}

export interface GitListBranchesResult {
  isGitRepo: boolean;
  locals: GitBranchRef[];
  remotes: GitBranchRef[];
}

/** Snapshot of the working tree's repository state (HEAD, branch, dirty). */
export interface GitRepositoryState {
  isGitRepo: boolean;
  /** Short name of the current branch (or "HEAD" in detached state). */
  branch?: string;
  /** Short SHA of HEAD. */
  head?: string;
  /** Number of files with uncommitted changes. */
  dirty?: number;
}

// 鈹€鈹€ Commit detail (plan 518) 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

export interface GitCommitDetailResult {
  isGitRepo: boolean;
  commit?: GitCommitInfo & {
    shortHash: string;
    body: string;
    author: string;
    authorEmail: string;
    authorDate: string;
    parents: string[];
    refs: string[];
    isMerge: boolean;
  };
  files?: GitReviewFile[];
  totals?: GitStatusTotals;
  patch?: string;
  truncated?: boolean;
  binary?: boolean;
  error?: string;
}

// 鈹€鈹€ Options bag for list-commits 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

export interface GitListCommitsOptions {
  count?: number;
  ref?: string;
  grep?: string;
  author?: string;
}

export interface GitAPI {
  status: (cwd: string) => Promise<GitStatusResult>;
  review: (cwd: string) => Promise<GitReviewResult>;
  reviewDiff: (cwd: string, filePath: string) => Promise<GitReviewDiffResult>;
  reviewFullDiff: (cwd: string) => Promise<GitReviewFullDiffResult>;
  reviewLatestTurn: (sessionId: string, cwd: string) => Promise<GitLatestTurnReviewResult>;
  /** Summaries of the session's persisted turn reviews, newest first. */
  reviewTurnHistory: (sessionId: string, cwd: string, limit?: number) => Promise<GitTurnHistoryResult>;
  /** Load one persisted turn review by its row id (see reviewTurnHistory). */
  reviewTurnDetail: (cwd: string, reviewId: string) => Promise<GitLatestTurnReviewResult>;
  /** Load the most recent persisted turn review for a given turnId. */
  reviewTurnByTurnId: (sessionId: string, cwd: string, turnId: string) => Promise<GitLatestTurnReviewResult>;
  /** Unified scoped review: unstaged / staged / uncommitted / commit. */
  reviewScoped: (cwd: string, scope: ReviewScopeParams) => Promise<GitReviewResult>;
  reviewScopedDiff: (cwd: string, scope: ReviewScopeParams, filePath: string) => Promise<GitReviewDiffResult>;
  listCommits: (cwd: string, count?: number) => Promise<GitListCommitsResult>;
  /** Read the detail of a single commit (subject, author, files, stats, diff). */
  commitDetail: (cwd: string, sha: string) => Promise<GitCommitDetailResult>;
  /** Enumerate local branches (current + others). */
  listBranches: (cwd: string) => Promise<GitListBranchesResult>;
  /** Snapshot of the working tree's repo state (HEAD, branch, dirty counts). */
  repoState: (cwd: string) => Promise<GitRepositoryState>;
  // Plan 583 ISS-24: `switchBranch` / `createBranch` / `commit` / `push` were
  // removed from this contract. They were exposed on the bridge but had no
  // handler, so every call rejected; and the code-review surface is
  // contractually read-only (AGENTS.md: "It is read-only: never add stage,
  // commit, push, reset, or other mutating Git controls here"). Declaring
  // them out of the type as well as out of the runtime bridge means adding a
  // mutating handler later is a deliberate, reviewable change to both files
  // rather than something a handler module can satisfy on its own.
}