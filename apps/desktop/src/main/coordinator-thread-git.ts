import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, join, resolve, relative, isAbsolute, sep } from "node:path";
import { connectWsClient } from "@duya-ai/client-sdk/ws";
import { describePull, githubGet, githubReviewQueue, repoFromConfig } from "./coding-session-git";

const actorId = /^act_[a-z0-9]{12,50}$/iu;
const worktreeName = /^[a-zA-Z0-9_-]{1,180}$/u;
const repoName = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/iu;
const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : {};

export function parsePullReference(value: unknown) {
  if (typeof value !== "string" || value.length > 220) return;
  const match = /^https:\/\/github\.com\/([^/?#]+\/[^/?#]+)\/pull\/([1-9][0-9]*)\/?$/u.exec(value.trim());
  if (!match || !repoName.test(match[1]) || /\/\.{1,2}$/u.test(match[1])) return;
  const number = Number(match[2]);
  if (!Number.isSafeInteger(number)) return;
  return { repo: match[1].toLowerCase(), number };
}

async function readSmall(file: string) {
  const fd = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await fd.stat()).isFile()) return;
    const buffer = Buffer.alloc(4097);
    const { bytesRead } = await fd.read(buffer, 0, buffer.length, 0);
    return bytesRead <= 4096 ? buffer.subarray(0, bytesRead).toString("utf8").trim() : undefined;
  } finally { await fd.close(); }
}

function fromWorkspace(root: string, path: string, base: string) {
  if (path.startsWith("/workspace/")) return resolve(root, path.slice("/workspace/".length));
  return resolve(base, path);
}

/** A linked worktree is not itself an authority to read arbitrary Git metadata. */
export async function readCoordinatorWorktree(root: string, mount: string) {
  try {
    const worktree = await realpath(mount);
    const name = relative(join(root, ".duya", "worktrees"), worktree);
    if (worktree !== mount || !worktreeName.test(name)) return;
    const git = join(root, ".git");
    if (!(await lstat(git)).isDirectory() || await realpath(git) !== git) return;
    const pointer = await readSmall(join(worktree, ".git"));
    if (!pointer?.startsWith("gitdir: ") || /[\r\n\u0000]/u.test(pointer)) return;
    const records = join(git, "worktrees");
    const admin = fromWorkspace(root, pointer.slice(8), worktree);
    if (dirname(admin) !== records || !worktreeName.test(relative(records, admin)) ||
      !(await lstat(admin)).isDirectory() || await realpath(admin) !== admin) return;
    const [common, backlink, head] = await Promise.all(["commondir", "gitdir", "HEAD"].map(file => readSmall(join(admin, file))));
    if (!common || !backlink || fromWorkspace(root, common, admin) !== git ||
      fromWorkspace(root, backlink, admin) !== join(worktree, ".git")) return;
    const branch = /^ref: refs\/heads\/([^\s\x00-\x1f]{1,250})$/u.exec(head ?? "")?.[1];
    if (branch) return { git, branch, detached: false };
    if (/^[0-9a-f]{40,64}$/iu.test(head ?? "")) return { git, branch: null, detached: true };
  } catch { return; }
}

type Endpoint = () => Promise<{ wsUrl: string; token: string; localConnectorHost?: boolean }>;
export function desktopCoordinatorGit(endpoint: Endpoint, protocol: string) {
  let active = 0;
  return async (input: unknown) => {
    const { projectId, workerId, pullUrl } = object(input);
    if (typeof projectId !== "string" || typeof workerId !== "string" ||
      !actorId.test(projectId) || !actorId.test(workerId) || active >= 4) return;
    const reference = pullUrl === undefined ? undefined : parsePullReference(pullUrl);
    if (pullUrl !== undefined && !reference) return { state: "invalid-link" };
    active++;
    try {
      const ep = await endpoint();
      if (!ep.localConnectorHost) return;
      const client = await connectWsClient(ep.wsUrl, { token: ep.token });
      let root: string, mount: string;
      try {
        const [{ actor: project }, { actor: child }] = await Promise.all([client.actors.get(projectId), client.actors.get(workerId)]);
        if (project.parent_actor_id || object(project.metadata).protocol !== protocol ||
          child.parent_actor_id !== projectId || project.environment?.environment.kind !== "local" ||
          child.environment?.environment.kind !== "local" ||
          child.environment.environment.id !== project.environment.environment.id) return;
        const parentMount = project.mounts.find(m => m.virtual_path === "/workspace")?.host_path;
        const childMount = child.mounts.find(m => m.virtual_path === "/workspace" && m.mode === "read_write")?.host_path;
        const workspace = project.environment.workspace.roots[0]?.path;
        if (!parentMount || !childMount || !workspace ||
          [parentMount, childMount, workspace].some(path => !isAbsolute(path))) return;
        root = await realpath(workspace);
        if (await realpath(parentMount) !== root) return;
        mount = childMount;
        // Lexically validate the only expected child shape before filesystem reads.
        if (!worktreeName.test(relative(join(root, ".duya", "worktrees"), mount)) || mount.endsWith(sep)) return;
      } finally { client.close(); }
      const metadata = await readCoordinatorWorktree(root, mount);
      if (!metadata) return;
      const info = { branch: metadata.branch, detached: metadata.detached };
      if (!reference) return { ...info, state: "local" };
      const config = join(metadata.git, "config");
      if (!(await lstat(config)).isFile() || await realpath(config) !== config) return { ...info, state: "unavailable" };
      const repos = await Promise.all([repoFromConfig(config, "origin"), repoFromConfig(config, "upstream")]);
      if (!repos.includes(reference.repo)) return { ...info, state: "other-repo" };
      try {
        const raw = await githubGet(`repos/${reference.repo}/pulls/${reference.number}`);
        const pull = await describePull(reference.repo, raw);
        if (!pull || pull.number !== reference.number) return { ...info, state: "unavailable" };
        const gate = pull.state === "open" ? await githubReviewQueue(reference.repo, reference.number).catch(() => undefined) : undefined;
        return { ...info, state: "verified", pull: { ...pull, ...(gate ? { gate } : {}) } };
      } catch { return { ...info, state: "unavailable" }; }
    } finally { active--; }
  };
}
