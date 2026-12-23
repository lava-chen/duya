import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { candidatePins, checkedCandidateSource, NATIVE_KERNEL_RECEIPT, stageCandidateKernel, verifyCandidateKernel } from "./native-kernel-candidate.mjs";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "duya-candidate-fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "source");
  mkdirSync(root);
  function git(...args) {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  }
  git("init", "-q");
  writeFileSync(join(root, "code"), "source snapshot");
  git("add", "code");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
  const commit = git("rev-parse", "HEAD");
  const tree = git("rev-parse", "HEAD^{tree}");
  const source = join(dir, "duya-kerneld");
  const bytes = Buffer.alloc(128);
  bytes.writeUInt32BE(0x7f454c46);
  bytes.set([2, 1, 1], 4);
  bytes.writeUInt16LE(3, 16);
  bytes.writeUInt16LE(0x3e, 18);
  bytes.writeUInt32LE(1, 20);
  writeFileSync(source, bytes);
  return { root, source, output: join(dir, "staged", "bin"), commit, tree, platform: "linux", arch: "x64" };
}

test("requires clean checkout and explicit matching product pins independently of workflow SHA", t => {
  const opts = fixture(t);
  assert.deepEqual(candidatePins({ DUYA_CANDIDATE_SHA: opts.commit, DUYA_CANDIDATE_TREE: opts.tree, GITHUB_SHA: "wrong" }),
    { commit: opts.commit, tree: opts.tree });
  assert.deepEqual(checkedCandidateSource(opts.root, opts), { commit: opts.commit, tree: opts.tree });
  assert.throws(() => checkedCandidateSource(opts.root, { commit: opts.commit.slice(0, 7), tree: opts.tree }), /full/);
  assert.throws(() => checkedCandidateSource(opts.root, { ...opts, tree: "0".repeat(40) }), /checkout/);
  writeFileSync(join(opts.root, "surprise"), "untracked");
  assert.throws(() => checkedCandidateSource(opts.root, opts), /dirty/);
});

test("verifies source pins, target and staged/copied kernel bytes", async t => {
  const opts = fixture(t);
  const receipt = await stageCandidateKernel(opts);
  const { receipt: verified, binary } = await verifyCandidateKernel(opts.output, opts);
  assert.deepEqual(receipt, verified);
  assert.equal(verified.bytes, 128);
  assert.match(verified.sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(readFileSync(binary), readFileSync(opts.source));
  await assert.rejects(verifyCandidateKernel(opts.output, { ...opts, arch: "arm64" }), /target/);
  await assert.rejects(verifyCandidateKernel(opts.output, { ...opts, commit: "0".repeat(40) }), /source/);
  appendFileSync(binary, "changed");
  await assert.rejects(verifyCandidateKernel(opts.output, opts), /bytes/);
  rmSync(join(opts.output, NATIVE_KERNEL_RECEIPT));
  await assert.rejects(verifyCandidateKernel(opts.output, opts), /ENOENT/);
});

test("rejects foreign architecture before creating a receipt", async t => {
  const opts = fixture(t);
  await assert.rejects(stageCandidateKernel({ ...opts, arch: "arm64" }), /architecture/);
  await assert.rejects(verifyCandidateKernel(opts.output, opts), /ENOENT/);
});
