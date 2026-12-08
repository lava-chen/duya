import type { HarnessConnection, VirtualFsClient } from "@duya-ai/harness-sdk";
import type { ChildMountSpec } from "@duya-ai/protocol";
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
  options: { updateGitExclude?: boolean } = {},
): Promise<string> {
  const relPath = worktreeRelativePath(taskId, attempt);
  const vPath = worktreeVirtualPath(taskId, attempt);

  if (options.updateGitExclude !== false) await ensureGitExcludes(fs, projectId);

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
    ["status", "--porcelain", "-uall"],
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

/**
 * Returns a full human-readable patch for a task's isolated Worktree
 * (tracked diffs plus newly created untracked files).
 */
export async function readWorktreeFullDiff(
  kernel: Pick<HarnessConnection, "invoke">,
  fs: Pick<VirtualFsClient, "readText">,
  worktreePath: string,
  projectId: string,
  taskId: string,
  attempt: number,
): Promise<string> {
  const diff = await runGit(
    kernel,
    ["diff", "--no-color", "HEAD"],
    worktreePath,
    `worktree:fulldiff:${projectId}:${taskId}:a${attempt}`,
    false,
  );
  const status = await runGit(
    kernel,
    ["status", "--porcelain", "-uall"],
    worktreePath,
    `worktree:fullstatus:${projectId}:${taskId}:a${attempt}`,
    false,
  );
  const untracked = status.stdout
    .split("\n")
    .filter((line) => line.startsWith("?? "))
    .map((line) => line.slice(3).trim())
    .filter((f) => f && !f.startsWith(".duya/") && !f.startsWith("coordinator/"));

  const sections: string[] = [];
  if (diff.stdout.trim()) {
    sections.push(diff.stdout.trim());
  }
  for (const rel of untracked) {
    const body = (await fs.readText(`${worktreePath}/${rel}`)) ?? "";
    sections.push(`--- /dev/null\n+++ b/${rel}\n${body.split("\n").map((l) => `+${l}`).join("\n")}`);
  }
  return sections.length > 0 ? sections.join("\n\n") : "(no changes in worktree)";
}

/**
 * Explicitly applies a reviewed Worktree's changed and untracked files onto
 * the main `/workspace` working tree. Fails closed if main has conflicting
 * uncommitted changes on any target file.
 */
export async function applyWorktreeChangesToMain(
  kernel: Pick<HarnessConnection, "invoke">,
  fs: Pick<VirtualFsClient, "stat" | "readText" | "write">,
  worktreePath: string,
  projectId: string,
  taskId: string,
  attempt: number,
): Promise<{ applied_files: string[] }> {
  const wtStatus = await runGit(
    kernel,
    ["status", "--porcelain", "-uall"],
    worktreePath,
    `worktree:apply-wt-status:${projectId}:${taskId}:a${attempt}`,
    false,
  );
  const changedFiles = wtStatus.stdout
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 3)
    .map((l) => l.slice(3).trim())
    .filter((f) => f && !f.startsWith(".duya/") && !f.startsWith("coordinator/"));

  if (changedFiles.length === 0) {
    return { applied_files: [] };
  }

  // Fail-closed check: refuse to overwrite dirty business files in main workspace.
  const mainStatus = await runGit(
    kernel,
    ["status", "--porcelain", "-uall"],
    "/workspace",
    `worktree:apply-main-status:${projectId}:${taskId}:a${attempt}`,
    false,
  );
  const mainDirty = new Set(
    mainStatus.stdout
      .split("\n")
      .map((l) => l.trimEnd())
      .filter((l) => l.length > 3)
      .map((l) => l.slice(3).trim()),
  );
  const conflicts = changedFiles.filter((f) => mainDirty.has(f));
  if (conflicts.length > 0) {
    throw new Error(
      `Fail-closed: main workspace has uncommitted edits on target file(s): ${conflicts.join(", ")}`,
    );
  }

  const appliedFiles: string[] = [];
  for (const rel of changedFiles) {
    const srcPath = `${worktreePath}/${rel}`;
    const dstPath = `/workspace/${rel}`;
    const stat = await fs.stat(srcPath, false);
    if (!stat.exists) continue;
    const content = (await fs.readText(srcPath)) ?? "";
    await fs.write(dstPath, content, {
      idempotencyKey: `worktree:apply:${projectId}:${taskId}:a${attempt}:${sha256Hex(rel).slice(0, 10)}`,
      createParents: true,
    });
    appliedFiles.push(rel);
  }
  return { applied_files: appliedFiles };
}
