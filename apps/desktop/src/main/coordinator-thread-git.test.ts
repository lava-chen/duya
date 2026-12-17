import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
const api = vi.hoisted(() => ({ actors: vi.fn(), github: vi.fn() }));
vi.mock("@duya-ai/client-sdk/ws", () => ({
  connectWsClient: vi.fn(async () => ({ actors: { get: api.actors }, close: vi.fn() })),
}));
vi.mock("./coding-session-git", async (original) => ({
  ...await original<typeof import("./coding-session-git")>(), githubGet: api.github,
}));
import { desktopCoordinatorGit, parsePullReference, readCoordinatorWorktree } from "./coordinator-thread-git";

it("accepts a literal GitHub pull reference, not arbitrary URLs, path escapes or credentials", () => {
  expect(parsePullReference("https://github.com/Example/repo/pull/45")).toEqual({ repo: "example/repo", number: 45 });
  for (const input of ["https://github.com.attacker.test/a/b/pull/1", "https://github.com/a/../pull/1",
    "https://foo@github.com/a/b/pull/1", "https://github.com/a/b/pull/3?token=x",
    "https://github.com/a/b/pull/9007199254740993", "https://github.com/a/b/issues/1"]) {
    expect(parsePullReference(input)).toBeUndefined();
  }
});

it("reads the actual detached and named Worker worktree and refuses unrelated or broken pointers", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "duya-thread-git-"));
  try {
    const root = await realpath(sandbox);
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
    git("init", "-q");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@invalid.test", "commit", "--allow-empty", "-qm", "seed");
    const tree = join(root, ".duya/worktrees/task-one");
    git("worktree", "add", "--detach", tree, "HEAD");
    expect(await readCoordinatorWorktree(root, tree)).toMatchObject({ branch: null, detached: true });
    execFileSync("git", ["-C", tree, "switch", "-c", "test/task-one"], { stdio: "pipe" });
    expect(await readCoordinatorWorktree(root, tree)).toMatchObject({ branch: "test/task-one", detached: false });
    const wrong = join(root, ".duya/worktrees/pretend");
    await mkdir(wrong);
    await writeFile(join(wrong, ".git"), "gitdir: /workspace/.git/worktrees/task-one\n");
    expect(await readCoordinatorWorktree(root, wrong)).toBeUndefined();
    await writeFile(join(tree, ".git"), `gitdir: ${root}/.git\n`);
    expect(await readCoordinatorWorktree(root, tree)).toBeUndefined();
  } finally { await rm(sandbox, { recursive: true, force: true }); }
});

it("confines a PR lookup to the real project's configured repo and authentic Worker mount", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "duya-thread-status-"));
  try {
    const root = await realpath(scratch);
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
    git("init", "-q");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@invalid.test", "commit", "--allow-empty", "-qm", "seed");
    git("remote", "add", "origin", "https://github.com/example/project.git");
    const tree = join(root, ".duya/worktrees/task-one");
    git("worktree", "add", "--detach", tree, "HEAD");
    const parentId = "act_00000000000000000000000001";
    const childId = "act_00000000000000000000000002";
    const parent = { parent_actor_id: null, metadata: { protocol: "duya.coordinator/v1" },
      environment: { environment: { kind: "local", id: "local:default" }, workspace: { roots: [{ path: root }] } },
      mounts: [{ virtual_path: "/workspace", host_path: root, mode: "read_write" }] };
    const child = { ...parent, parent_actor_id: parentId,
      mounts: [{ virtual_path: "/workspace", host_path: tree, mode: "read_write" }] };
    const query = desktopCoordinatorGit(async () => ({ wsUrl: "unused", token: "unused", localConnectorHost: true }), "duya.coordinator/v1");
    api.github.mockReset();
    api.actors.mockImplementation(async id => ({ actor: id === parentId ? parent : { ...child, parent_actor_id: "other" } }));
    const payload = { projectId: parentId, workerId: childId };
    const pullUrl = "https://github.com/example/project/pull/14";
    expect(await query({ ...payload, pullUrl })).toBeUndefined();
    api.actors.mockImplementation(async id => ({ actor: id === parentId ? parent : child }));
    expect(await query(payload)).toMatchObject({ detached: true, state: "local" });
    expect(await query({ ...payload, pullUrl: "https://github.com/other/repo/pull/14" })).toMatchObject({ state: "other-repo" });
    expect(api.github).not.toHaveBeenCalled();
    api.github.mockResolvedValueOnce({ number: 14, state: "closed", merged: true });
    expect(await query({ ...payload, pullUrl })).toMatchObject({ state: "verified", pull: { number: 14, state: "merged" } });
    expect(api.github).toHaveBeenCalledExactlyOnceWith("repos/example/project/pulls/14");
    await rm(tree, { recursive: true, force: true });
    expect(await query({ ...payload, pullUrl })).toBeUndefined();
    expect(api.github).toHaveBeenCalledTimes(1);
  } finally { await rm(scratch, { recursive: true, force: true }); }
});
