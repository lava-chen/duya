import type { KernelClient } from "@duya-ai/client-sdk";
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const PATH = "/usr/local/bin:/usr/bin:/bin";
const gitEnv = { PATH, LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0" };
const openDir = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const LIMIT = 64 * 1024 * 1024;
const entryLimit = 10_000;
const idPattern = /^auto-[A-Za-z0-9_-]+$/;
const basePattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const git = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
type Origin = { repository: string; base_head: string; sourceDevice: number; sourceInode: number };
type Entry = { path: string; mode: "100644" | "100755"; bytes: Buffer };
export type AutoReview = { id: string; repository: string; baseHead: string; diff: string; summary: string; digest: string };

async function privateDir(dir: string, create = false, privateMode = true) {
  if (create) await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  const info = await lstat(dir);
  if (!info.isDirectory() || (privateMode && (info.mode & 0o077) !== 0) || info.uid !== process.getuid?.() || await realpath(dir) !== dir) {
    throw new Error("Auto review requires private, owner-controlled directories (mode 0700) without symlinks.");
  }
}

async function stores(home: string, create = false) {
  const parent = path.join(await realpath(home), ".duya");
  // The existing data directory need not be mode 0700, but cannot be shared writable.
  if (create) await mkdir(parent, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => { if (e.code !== "EEXIST") throw e; });
  const info = await lstat(parent);
  if (!info.isDirectory() || (info.mode & 0o022) !== 0 || info.uid !== process.getuid?.() || await realpath(parent) !== parent) {
    throw new Error("Auto review requires an owner-controlled .duya directory.");
  }
  const state = path.join(parent, "auto-review");
  await privateDir(state, create);
  return { state, work: path.join(parent, "auto-workspaces") };
}

function assertId(id: string) {
  if (!idPattern.test(id)) throw new Error("Expected an auto workspace ID from /auto list.");
}

function assertName(name: string) {
  if (!name || name === "." || name === ".." || /[\x00-\x1f\x7f\\/]/.test(name) ||
      /^\.git[ .]*$/i.test(name) || /^git~[1-9][0-9]*[ .]*$/i.test(name)) {
    throw new Error("Auto review rejected a protected or invalid pathname.");
  }
}

async function scan(root: string): Promise<Entry[]> {
  const initial = await open(root, openDir);
  const files: Entry[] = [];
  let total = 0;
  let entries = 0;
  const device = (await initial.stat()).dev;
  async function visit(fd: number, relative: string, depth: number) {
    if (depth > 64) throw new Error("Auto workspace directory depth exceeds the review limit.");
    const pinned = `/proc/self/fd/${fd}`;
    const names = await readdir(pinned, { encoding: "buffer" });
    for (const raw of names) {
      if (++entries > entryLimit) throw new Error("Auto workspace exceeds the review entry limit.");
      const name = raw.toString("utf8");
      if (!Buffer.from(name).equals(raw)) throw new Error("Auto review requires UTF-8 pathnames.");
      assertName(name);
      const src = path.join(pinned, name);
      const relativePath = relative ? `${relative}/${name}` : name;
      const info = await lstat(src);
      if (info.dev !== device) throw new Error("Auto review rejected an unexpected filesystem mount.");
      if (info.isDirectory()) {
        const nested = await open(src, openDir);
        try { await visit(nested.fd, relativePath, depth + 1); } finally { await nested.close(); }
        continue;
      }
      if (!info.isFile() || info.nlink !== 1) throw new Error("Auto review refuses symlinks, hardlinks, and special files.");
      const handle = await open(src, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const actual = await handle.stat();
        if (!actual.isFile() || actual.nlink !== 1 || actual.ino !== info.ino || actual.dev !== info.dev) {
          throw new Error("Auto workspace changed during review.");
        }
        if (actual.size > LIMIT - total) throw new Error("Auto workspace exceeds the 64 MiB review limit.");
        const bytes = Buffer.allocUnsafe(actual.size + 1);
        let used = 0;
        while (used < bytes.length) {
          const { bytesRead } = await handle.read(bytes, used, bytes.length - used, null);
          if (!bytesRead) break;
          used += bytesRead;
        }
        if (used !== actual.size) throw new Error("Auto workspace changed during review.");
        total += used;
        files.push({ path: relativePath, bytes: bytes.subarray(0, used), mode: actual.mode & 0o100 ? "100755" : "100644" });
      } finally { await handle.close(); }
    }
  }
  try { await visit(initial.fd, "", 0); } finally { await initial.close(); }
  return files.sort((a, b) => a.path < b.path ? -1 : a.path === b.path ? 0 : 1);
}

async function gitRun(args: string[], cwd: string) {
  return (await exec("git", [...git, ...args], { cwd, env: gitEnv, maxBuffer: 2 * LIMIT, timeout: 30_000 })).stdout;
}

async function runWithInput(args: string[], cwd: string, buffers: readonly Buffer[], env = gitEnv) {
  const child = spawn("git", [...git, ...args], { cwd, env, stdio: ["pipe", "ignore", "ignore"], timeout: 30_000 });
  const exit = new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", status => status === 0 ? resolve() : reject(new Error("Git refused the reviewed changes.")));
    child.stdin.on("error", reject);
  });
  const input = async () => {
    for (const buffer of buffers) {
      await new Promise<void>((resolve, reject) => child.stdin.write(buffer, error => error ? reject(error) : resolve()));
    }
    child.stdin.end();
  };
  try { await Promise.all([exit, input()]); } finally { child.kill(); }
}

async function importTree(scratch: string, ref: string, entries: Entry[]) {
  const header = Buffer.from(`commit refs/heads/${ref}\ncommitter Duya <duya@localhost> 1 +0000\ndata 0\n\ndeleteall\n`);
  const parts: Buffer[] = [header];
  for (const file of entries) {
    parts.push(Buffer.from(`M ${file.mode} inline ${JSON.stringify(file.path)}\ndata ${file.bytes.length}\n`), file.bytes, Buffer.from("\n"));
  }
  parts.push(Buffer.from("\ndone\n"));
  await runWithInput(["fast-import", "--quiet", "--done", "--force"], scratch, parts);
}

export async function registerAutoReview(home: string, workspace: string, repository: string, base_head: string) {
  const { state } = await stores(home, true);
  const id = path.basename(workspace);
  assertId(id);
  if (!basePattern.test(base_head)) throw new Error("Cannot register an unpinned auto workspace.");
  const source = await lstat(repository);
  const dir = path.join(state, id);
  await mkdir(dir, { mode: 0o700 });
  try {
    // Pin the exact export before the container starts, including export-ignore/export-subst behavior.
    await gitRun(["init", "--bare", "--quiet", "--template=", "."], dir);
    await importTree(dir, "base", await scan(workspace));
    await writeFile(path.join(dir, "origin.json"), JSON.stringify({
      repository, base_head, sourceDevice: source.dev, sourceInode: source.ino,
    } satisfies Origin), { flag: "wx", mode: 0o600 });
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    throw e;
  }
}

async function readOrigin(state: string, id: string): Promise<Origin> {
  const dir = path.join(state, id);
  await privateDir(dir);
  const file = await open(path.join(dir, "origin.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let origin: unknown;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 8192 || info.uid !== process.getuid?.() || (info.mode & 0o077)) throw new Error("Invalid auto review origin.");
    origin = JSON.parse(await file.readFile("utf8"));
  } finally { await file.close(); }
  if (!origin || typeof origin !== "object" || !("base_head" in origin) || typeof origin.base_head !== "string" ||
      !basePattern.test(origin.base_head) || !("repository" in origin) || typeof origin.repository !== "string" ||
      !path.isAbsolute(origin.repository) || !("sourceDevice" in origin) || typeof origin.sourceDevice !== "number" ||
      !("sourceInode" in origin) || typeof origin.sourceInode !== "number") throw new Error("Invalid auto review origin.");
  return origin as Origin;
}

export async function listAutoReviews(home = homedir()) {
  const directories = await stores(home, true);
  const ids = await privateDir(directories.work).then(() => readdir(directories.work, { withFileTypes: true })).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return Promise.all(ids.filter(entry => entry.isDirectory() && idPattern.test(entry.name))
    .map(entry => entry.name).sort().map(async id => {
      try {
        return { id, ...await readOrigin(directories.state, id) };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return { id, repository: null, base_head: null };
      }
    }));
}

async function locked<T>(id: string, home: string, run: (state: string, root: string) => Promise<T>): Promise<T> {
  assertId(id);
  const { state, work } = await stores(home, true);
  await privateDir(work);
  const root = path.join(work, id);
  await privateDir(root, false, false);
  const lock = await open(root, openDir);
  try {
    const result = spawnSync("flock", ["-n", "-x", "3"], { env: { PATH }, stdio: ["ignore", "ignore", "ignore", lock.fd], timeout: 3000 });
    if (result.status !== 0) throw new Error("Cannot lock the auto workspace. Wait for the managed job to finish and retry.");
    const live = await lstat(root);
    const held = await lock.stat();
    if (live.ino !== held.ino || live.dev !== held.dev || !live.isDirectory()) throw new Error("Auto workspace changed before review.");
    return await run(state, root);
  } finally { await lock.close(); }
}

async function review(id: string, store: string, root: string): Promise<AutoReview & { bytes: Buffer; origin: Origin }> {
  const origin = await readOrigin(store, id).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw new Error("This workspace has no trusted baseline. It can be discarded, but not applied.");
    throw error;
  });
  const state = path.join(store, id);
  await importTree(state, "candidate", await scan(root));
  const comparison = ["refs/heads/base", "refs/heads/candidate", "--"];
  const flags = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames"];
  const { stdout: bytes } = await exec("git", [...git, ...flags, "--binary", "--full-index", "--src-prefix=a/", "--dst-prefix=b/", ...comparison], {
    cwd: state, env: gitEnv, maxBuffer: 2 * LIMIT, timeout: 30_000, encoding: "buffer",
  });
  const diff = bytes.toString("utf8");
  const summary = await gitRun([...flags, "--stat", ...comparison], state);
  const digest = createHash("sha256").update(JSON.stringify([id, origin])).update("\0").update(bytes).digest("hex");
  return { id, repository: origin.repository, baseHead: origin.base_head, diff, summary, digest, bytes, origin };
}

export function inspectAutoReview(id: string, home = homedir()) {
  return locked(id, home, async (state, root): Promise<AutoReview> => {
    const { bytes: _bytes, origin: _origin, ...result } = await review(id, state, root);
    return result;
  });
}

export function exportAutoPatch(id: string, home = homedir()) {
  return locked(id, home, async (store, root) => {
    const result = await review(id, store, root);
    const state = path.join(store, id);
    if (!result.diff) throw new Error("This auto workspace has no changes.");
    const output = path.join(state, `${result.digest}.patch`);
    await writeFile(output, result.bytes, { flag: "wx", mode: 0o600 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    return output;
  });
}

async function retire(state: string, root: string) {
  // Stop new Kernel leases before deleting any content. Remove only this workspace.
  const tomb = await mkdtemp(path.join(path.dirname(root), ".retired-"));
  try { await rename(root, path.join(tomb, "workspace")); }
  catch (e) { await rm(tomb, { recursive: true, force: true }); throw e; }
  await rm(tomb, { recursive: true, force: true });
  // Keep previously exported patches, with their original path, independently of the workspace.
  const valid = await privateDir(state).then(() => true).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; return false; });
  if (!valid) return;
  const files = await readdir(state).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
  if (!files) return;
  for (const name of files) {
    if (!/^[a-f0-9]{64}\.patch$/.test(name)) await rm(path.join(state, name), { recursive: true, force: true });
  }
  if (!(await readdir(state)).length) await rm(state, { recursive: true, force: true });
}

export function discardAutoReview(id: string, home = homedir()) {
  return locked(id, home, (state, root) => retire(path.join(state, id), root));
}

/** Only the trusted terminal approval binding may call this, with the digest the user saw. */
export function applyAutoReview(id: string, approvedDigest: string, home = homedir()) {
  return locked(id, home, async (store, root) => {
    const result = await review(id, store, root);
    const state = path.join(store, id);
    const { origin } = result;
    if (!result.diff || result.digest !== approvedDigest) throw new Error("Changes differ from the approved review. Review again before applying.");
    const src = await lstat(origin.repository);
    if (await realpath(origin.repository) !== origin.repository || !src.isDirectory() ||
        src.dev !== origin.sourceDevice || src.ino !== origin.sourceInode ||
        (await gitRun(["rev-parse", "--show-toplevel"], origin.repository)).trim() !== origin.repository ||
        (await gitRun(["rev-parse", "--verify", "HEAD^{commit}"], origin.repository)).trim() !== origin.base_head ||
        (await gitRun(["status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=none"], origin.repository)).length) {
      throw new Error("Source repository changed since export or has uncommitted changes. Nothing was applied. Use /auto patch to export only.");
    }
    // Check the touched paths against the exact exported baseline, even when
    // the main index hides changes via assume-unchanged or skip-worktree.
    // Only a private temporary index is updated; the source index is untouched.
    const staging = await mkdtemp(path.join(state, "apply-"));
    try {
      const patch = result.bytes;
      const context = [`--git-dir=${state}`, `--work-tree=${origin.repository}`];
      const env = { ...gitEnv, GIT_INDEX_FILE: path.join(staging, "index") };
      await exec("git", [...git, ...context, "read-tree", "refs/heads/base"], { env, cwd: origin.repository, timeout: 30_000 });
      await exec("git", [...git, ...context, "update-index", "--refresh"], { env, cwd: origin.repository, timeout: 30_000 });
      const args = [...context, "apply", "--index", "--binary", "--whitespace=nowarn"];
      await runWithInput([...args, "--check", "-"], origin.repository, [patch], env);
      if ((await gitRun(["rev-parse", "--verify", "HEAD^{commit}"], origin.repository)).trim() !== origin.base_head) {
        throw new Error("Source HEAD moved during approval.");
      }
      await runWithInput([...args, "-"], origin.repository, [patch], env);
    } catch {
      throw new Error("Git could not apply the reviewed patch safely. The snapshot was retained; use /auto patch.");
    } finally { await rm(staging, { recursive: true, force: true }); }
    await retire(state, root).catch(() => {
      throw new Error("Changes were applied to the source worktree, but snapshot cleanup failed. Do not reapply; inspect storage before retrying cleanup.");
    });
    return result;
  });
}


export function bindAutoReview(kernel: KernelClient, home = homedir()) {
  return {
    list: () => listAutoReviews(home),
    inspect: (id: string) => inspectAutoReview(id, home),
    patch: (id: string) => exportAutoPatch(id, home),
    discard: (id: string) => discardAutoReview(id, home),
    async prepare(actorId: string, id: string, digest: string): Promise<string> {
      const ticket = await kernel.workspaceAuto.prepareApply({ actor_id: actorId, workspace_id: id, digest });
      return ticket.trap_id;
    },
    async respond(trapId: string, decision: "approve" | "deny", id: string, digest: string) {
      await kernel.traps.resolve({ trap_id: trapId, decision, payload: null, idempotency_key: `auto-review:${trapId}:${decision}` });
      if (decision === "deny") return;
      await kernel.workspaceAuto.consumeApply({ trap_id: trapId, workspace_id: id, digest });
      await applyAutoReview(id, digest, home);
    },
  };
}
