import type { HarnessConnection, VirtualFsClient } from "@duya/harness-sdk";
import type { ChildMountSpec } from "@duya/protocol";
import {
  COORDINATOR_MEMORY_DIR,
  WORKER_MEMORY_MOUNT_PATH,
  sha256Hex,
  type WorktreeDiffSummary,
} from "./protocol.js";

export const WORKTREE_ROOT_REL = ".duya/worktrees" as const;
export const WORKTREE_ROOT_VIRTUAL = `/workspace/${WORKTREE_ROOT_REL}` as const;

/**
 * Sanitizes an arbitrary task ID into a safe, collision-resistant directory slug
 * inside `/workspace/.duya/worktrees`.
 */
export function sanitizeWorktreeSlug(taskId: string, attempt: number): string {
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new TypeError(`Expected positive integer attempt, got ${String(attempt)}`);
  }
  const cleaned = taskId
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 32) || "task";
  const shortHash = sha256Hex(taskId).slice(0, 8);
  return `${cleaned}-${shortHash}-a${attempt}`;
}

export function worktreeRelativePath(taskId: string, attempt: number): string {
  return `${WORKTREE_ROOT_REL}/${sanitizeWorktreeSlug(taskId, attempt)}`;
}

export function worktreeVirtualPath(taskId: string, attempt: number): string {
  return `/workspace/${worktreeRelativePath(taskId, attempt)}`;
}

/**
 * Builds attenuated ChildMountSpec entries strictly within the Coordinator's
 * `/workspace` mount so isolated workers see their worktree as `/workspace`
 * and shared project memory as read-only `/memory`.
 */
export function buildIsolatedChildMounts(worktreePath?: string): ChildMountSpec[] {
  const fromWorkspace = worktreePath ?? "/workspace";
  if (fromWorkspace !== "/workspace" && !fromWorkspace.startsWith("/workspace/")) {
    throw new Error(`Worktree path must stay inside /workspace, got ${fromWorkspace}`);
  }
  return [
    {
      virtual_path: "/workspace",
      from_parent_path: fromWorkspace,
      mode: "read_write",
    },
    {
      virtual_path: WORKER_MEMORY_MOUNT_PATH,
      from_parent_path: COORDINATOR_MEMORY_DIR,
      mode: "read_only",
    },
  ];
}

function readProcessStdout(output: unknown): string {
  if (!output || typeof output !== "object" || Array.isArray(output)) return "";
  const rec = output as Record<string, unknown>;
  return typeof rec.stdout === "string" ? rec.stdout : "";
}

function readProcessExitCode(output: unknown): number {
  if (!output || typeof output !== "object" || Array.isArray(output)) return -1;
  const rec = output as Record<string, unknown>;
  return typeof rec.exit_code === "number" ? rec.exit_code : -1;
}

function readProcessStderr(output: unknown): string {
  if (!output || typeof output !== "object" || Array.isArray(output)) return "";
  const rec = output as Record<string, unknown>;
  return typeof rec.stderr === "string" ? rec.stderr : "";
}

async function runGit(
  kernel: Pick<HarnessConnection, "invoke">,
  args: string[],
  cwd: string,
  idempotencyKey: string,
  sideEffect: boolean,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const reply = await kernel.invoke(
    "/process",
    "run",
    { program: "/usr/bin/git", args, cwd },
    { idempotencyKey, sideEffect },
  );
  return {
    exitCode: readProcessExitCode(reply.output),
    stdout: readProcessStdout(reply.output),
    stderr: readProcessStderr(reply.output),
  };
}

/**
 * Ensures `.duya/` and `coordinator/` are ignored in `.git/info/exclude` so
 * Coordinator metadata and worktrees never pollute business git status/diffs.
 */
async function ensureGitExcludes(fs: Pick<VirtualFsClient, "stat" | "readText" | "write">, projectId: string): Promise<void> {
  const excludePath = "/workspace/.git/info/exclude";
  const stat = await fs.stat(excludePath, false);
  const existing = stat.exists ? ((await fs.readText(excludePath)) ?? "") : "";
  const needed = [".duya/", "coordinator/"].filter((line) => !existing.includes(line));
  if (needed.length === 0) return;
  const updated = `${existing.trimEnd()}\n${needed.join("\n")}\n`;
  await fs.write(excludePath, updated, {
    idempotencyKey: `worktree:exclude:${projectId}:${sha256Hex(updated).slice(0, 12)}`,
    createParents: true,
  });
}

/**
 * Idempotently creates a detached per-task Git Worktree inside `/workspace/.duya/worktrees/`.
 * Safe across Coordinator restarts: if the worktree already exists, returns immediately.
 */
export async function ensureTaskWorktree(
  kernel: Pick<HarnessConnection, "invoke">,
  fs: Pick<VirtualFsClient, "stat" | "readText" | "write">,
  projectId: string,
  taskId: string,
  attempt: number,
): Promise<string> {
  const relPath = worktreeRelativePath(taskId, attempt);
  const vPath = worktreeVirtualPath(taskId, attempt);

  await ensureGitExcludes(fs, projectId);

  const existingGit = await fs.stat(`${vPath}/.git`, false);
  if (existingGit.exists) {
    return vPath;
  }

  const res = await runGit(
    kernel,
    ["worktree", "add", "--detach", relPath, "HEAD"],
    "/workspace",
    `worktree:add:${projectId}:${taskId}:a${attempt}`,
    true,
  );
  if (res.exitCode !== 0) {
    throw new Error(
      `Failed to create git worktree at ${vPath} (exit ${res.exitCode}): ${res.stderr.trim() || res.stdout.trim()}`,
    );
  }
  return vPath;
}

/**
 * Inspects a task's isolated Git Worktree read-only and returns changed files
 * plus a concise diff summary for Coordinator status projection (never auto-merges).
 */
export async function inspectWorktreeDiff(
  kernel: Pick<HarnessConnection, "invoke">,
  worktreePath: string,
  projectId: string,
  taskId: string,
  attempt: number,
): Promise<WorktreeDiffSummary> {
  const status = await runGit(
    kernel,
    ["status", "--porcelain"],
    worktreePath,
    `worktree:status:${projectId}:${taskId}:a${attempt}`,
    false,
  );
  const changedFiles = status.stdout
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 3)
    .map((line) => line.slice(3).trim())
    .filter((file) => !file.startsWith(".duya/") && !file.startsWith("coordinator/"));

  const diffStat = await runGit(
    kernel,
    ["diff", "--stat", "HEAD"],
    worktreePath,
    `worktree:diffstat:${projectId}:${taskId}:a${attempt}`,
    false,
  );
  const diffFull = await runGit(
    kernel,
    ["diff", "--no-color", "HEAD"],
    worktreePath,
    `worktree:diff:${projectId}:${taskId}:a${attempt}`,
    false,
  );

  const rawSummary = diffFull.stdout.trim();
  const truncatedSummary =
    rawSummary.length > 1600 ? `${rawSummary.slice(0, 1600)}\n... (truncated)` : rawSummary;

  return {
    worktree_path: worktreePath,
    changed_files: changedFiles,
    diff_stat: diffStat.stdout.trim() || (changedFiles.length > 0 ? `${changedFiles.length} untracked/changed file(s)` : "no tracked diff"),
    diff_summary: truncatedSummary,
  };
}

/**
 * Cleanly removes a previously created per-task Git Worktree and prunes git metadata.
 */
export async function cleanupTaskWorktree(
  kernel: Pick<HarnessConnection, "invoke">,
  projectId: string,
  taskId: string,
  attempt: number,
): Promise<void> {
  const relPath = worktreeRelativePath(taskId, attempt);
  await runGit(
    kernel,
    ["worktree", "remove", "--force", relPath],
    "/workspace",
    `worktree:remove:${projectId}:${taskId}:a${attempt}`,
    true,
  );
  await runGit(
    kernel,
    ["worktree", "prune"],
    "/workspace",
    `worktree:prune:${projectId}:${taskId}:a${attempt}`,
    true,
  );
}
