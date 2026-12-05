import { execFileSync, spawnSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, open, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { applyAutoReview, discardAutoReview, exportAutoPatch, inspectAutoReview, listAutoReviews, registerAutoReview } from "./auto-review.js";

async function fixture(run: (f: { home: string; repo: string; snapshot: string; id: string; git: (...args: string[]) => string }) => Promise<void>) {
  const home = await mkdtemp(path.join(tmpdir(), "duya-auto-review-"));
  const repo = path.join(home, "repo");
  const id = "auto-fixture";
  const snapshot = path.join(home, ".duya", "auto-workspaces", id);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=Duya Test", "-c", "user.email=test@invalid.example", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" }).trim();
  try {
    await mkdir(repo);
    git("init", "-q");
    await mkdir(snapshot, { recursive: true, mode: 0o700 });
    for (const dir of [repo, snapshot]) await writeFile(path.join(dir, "source.ts"), "export const answer = 1;\n");
    git("add", "source.ts");
    git("commit", "-qm", "Baseline");
    await registerAutoReview(home, snapshot, repo, git("rev-parse", "HEAD"));
    await run({ home, repo, snapshot, id, git });
  } finally { await rm(home, { recursive: true, force: true }); }
}

it("reviews a deterministic patch, applies approved bytes only, and cleans the snapshot", async () => fixture(async ({ home, repo, snapshot, id, git }) => {
  await writeFile(path.join(snapshot, "source.ts"), "export const answer = 42;\n");
  await writeFile(path.join(snapshot, 'é "asset".bin'), Buffer.from([0, 0xff, 3]));
  const initial = await inspectAutoReview(id, home);
  expect(initial.diff).toContain("+export const answer = 42;");
  expect(await listAutoReviews(home)).toMatchObject([{ id, base_head: git("rev-parse", "HEAD") }]);
  const patch = await exportAutoPatch(id, home);
  expect(await readFile(patch, "utf8")).toBe(initial.diff);
  await expect(applyAutoReview(id, "wrong", home)).rejects.toThrow("approved review");
  await applyAutoReview(id, initial.digest, home);
  expect(await readFile(path.join(repo, "source.ts"), "utf8")).toContain("42");
  expect(await readFile(path.join(repo, 'é "asset".bin'))).toEqual(Buffer.from([0, 0xff, 3]));
  expect(git("rev-parse", "HEAD")).toBe(initial.baseHead);
  expect(git("diff", "--cached")).toBe("");
  await expect(lstat(snapshot)).rejects.toThrow();
  expect(await listAutoReviews(home)).toEqual([]);
  expect(await readFile(patch, "utf8")).toBe(initial.diff);
}));

it("preserves the snapshot if the source is dirty or its HEAD moved", async () => fixture(async ({ home, repo, snapshot, id, git }) => {
  await writeFile(path.join(snapshot, "source.ts"), "new\n");
  const initial = await inspectAutoReview(id, home);
  await writeFile(path.join(repo, "source.ts"), "user change\n");
  await expect(applyAutoReview(id, initial.digest, home)).rejects.toThrow("uncommitted changes");
  expect(await readFile(path.join(repo, "source.ts"), "utf8")).toBe("user change\n");
  git("add", "source.ts");
  git("commit", "-qm", "Move HEAD");
  await expect(applyAutoReview(id, initial.digest, home)).rejects.toThrow("changed since export");
  expect(await exportAutoPatch(id, home)).toMatch(/\.patch$/);
  await discardAutoReview(id, home);
  await expect(lstat(snapshot)).rejects.toThrow();
}));

it("refuses untrusted snapshot entries and invalid ids before preparing a patch", async () => fixture(async ({ home, repo, snapshot, id, git }) => {
  await symlink(path.join(repo, "source.ts"), path.join(snapshot, "link"));
  await expect(inspectAutoReview(id, home)).rejects.toThrow("refuses symlinks");
  await rm(path.join(snapshot, "link"));
  await mkdir(path.join(snapshot, "nested", ".git", "hooks"), { recursive: true });
  await writeFile(path.join(snapshot, "nested", ".git", "hooks", "fixture"), "inert marker");
  await expect(inspectAutoReview(id, home)).rejects.toThrow("protected or invalid pathname");
  await expect(inspectAutoReview("../repo", home)).rejects.toThrow("workspace ID");
  expect(git("status", "--porcelain")).toBe("");
}));

it("does not review or retire a workspace leased by execution", async () => fixture(async ({ home, snapshot, id }) => {
  const lease = await open(snapshot, "r");
  try {
    expect(spawnSync("flock", ["-s", "-n", "3"], { stdio: ["ignore", "ignore", "ignore", lease.fd] }).status).toBe(0);
    await expect(inspectAutoReview(id, home)).rejects.toThrow("Wait for the managed job");
    await expect(discardAutoReview(id, home)).rejects.toThrow("Wait for the managed job");
  } finally { await lease.close(); }
  expect(await inspectAutoReview(id, home)).toMatchObject({ diff: "" });
}));

it("rejects changes after review, including source edits hidden by the main index", async () => fixture(async ({ home, repo, snapshot, id, git }) => {
  await writeFile(path.join(snapshot, "source.ts"), "reviewed\n");
  const original = await inspectAutoReview(id, home);
  await writeFile(path.join(snapshot, "source.ts"), "updated after review\n");
  await expect(applyAutoReview(id, original.digest, home)).rejects.toThrow("approved review");
  const next = await inspectAutoReview(id, home);
  git("update-index", "--assume-unchanged", "source.ts");
  await writeFile(path.join(repo, "source.ts"), "existing local edits\n");
  expect(git("status", "--porcelain")).toBe("");
  await expect(applyAutoReview(id, next.digest, home)).rejects.toThrow("could not apply");
  expect(await readFile(path.join(repo, "source.ts"), "utf8")).toBe("existing local edits\n");
}));

it("lists older snapshots but requires a trusted origin to preview or apply one", async () => fixture(async ({ home, snapshot }) => {
  const legacy = path.join(path.dirname(snapshot), "auto-legacy");
  await mkdir(legacy, { mode: 0o700 });
  expect(await listAutoReviews(home)).toContainEqual({ id: "auto-legacy", repository: null, base_head: null });
  await expect(inspectAutoReview("auto-legacy", home)).rejects.toThrow("no trusted baseline");
  await discardAutoReview("auto-legacy", home);
  await expect(lstat(legacy)).rejects.toThrow();
  expect((await listAutoReviews(home)).map(entry => entry.id)).toEqual(["auto-fixture"]);
}));
