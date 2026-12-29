import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createReceipt, verifyReceipt } from "./release-receipt.mjs";

const commit = "0123456789abcdef0123456789abcdef01234567";
const version = "0.1.0";
const hash = value => createHash("sha256").update(value).digest("hex");
const names = {
  darwin: ["DUYA-0.1.0-arm64.dmg", "DUYA-0.1.0-arm64.zip", "duya-cli-0.1.0-darwin-arm64.tar.gz"],
  win32: ["DUYA.Setup.0.1.0.x64.exe", "duya-cli-0.1.0-win-x64.tar.gz"],
  linux: ["DUYA-0.1.0-arm64.AppImage", "DUYA-0.1.0-arm64.deb", "DUYA-0.1.0-aarch64.rpm", "duya-cli-0.1.0-linux-arm64.tar.gz"],
};

async function fixture(t, platform = "darwin", client = "both") {
  const dir = await mkdtemp(join(tmpdir(), "duya artifact receipt "));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const selected = names[platform].filter(name => client === "both" || name.startsWith("duya-cli") === (client === "cli"));
  for (const name of selected) await writeFile(join(dir, name), `fixture bytes for ${name}\n`);
  return { dir, commit, version, platform, arch: platform === "win32" ? "x64" : "arm64", client };
}

test("pins Mac dual-format Desktop and CLI artifacts and checks each byte against trusted metadata", async t => {
  const opts = await fixture(t);
  const result = await createReceipt(opts);
  assert.equal(result.artifactCount, 3);
  assert.equal(result.assurance, "artifact-integrity-only");
  const bytes = await readFile(join(opts.dir, result.receipt));
  assert.equal(result.receiptSha256, hash(bytes));
  const doc = JSON.parse(bytes);
  assert.deepEqual(doc.artifacts.map(row => row.client).sort(), ["cli", "desktop", "desktop"]);
  assert.ok(doc.artifacts.every(row => row.size > 0 && row.sha256.length === 64));
  assert.deepEqual(await verifyReceipt({ ...opts, receiptSha256: result.receiptSha256 }), result);
});

test("supports the Windows installer and CLI while rejecting mismatched target/commit", async t => {
  const opts = await fixture(t, "win32");
  const result = await createReceipt(opts);
  const checked = { ...opts, receiptSha256: result.receiptSha256 };
  assert.deepEqual(await verifyReceipt(checked), result);
  await assert.rejects(verifyReceipt({ ...checked, arch: "arm64" }), /scope mismatch: architecture/);
  await assert.rejects(verifyReceipt({ ...checked, commit: "f".repeat(40) }), /scope mismatch: commit/);
  await assert.rejects(verifyReceipt({ ...checked, version: "0.8.1" }), /scope mismatch: version/);
});

test("supports a separately staged CLI without claiming Desktop coverage", async t => {
  const opts = await fixture(t, "linux", "cli");
  const result = await createReceipt(opts);
  assert.equal(result.artifactCount, 1);
  await assert.rejects(verifyReceipt({ ...opts, client: "both", receiptSha256: result.receiptSha256 }), /schema or client/);
});

test("rejects same-size modified artifact and stale/extra asset inventory", async t => {
  const opts = await fixture(t, "win32");
  const { receiptSha256 } = await createReceipt(opts);
  const artifact = join(opts.dir, names.win32[0]);
  const source = await readFile(artifact);
  await writeFile(artifact, "A".repeat(source.length));
  await assert.rejects(verifyReceipt({ ...opts, receiptSha256 }), /Artifact bytes changed/);
  await writeFile(artifact, source);
  await writeFile(join(opts.dir, "DUYA.Setup.0.8.1.x64.exe"), "unrelated stale asset");
  await assert.rejects(verifyReceipt({ ...opts, receiptSha256 }), /Unexpected file/);
});

test("rejects missing pinned fingerprint and a rewritten self-consistent artifact set", async t => {
  const original = await fixture(t);
  const pinned = await createReceipt(original);
  const substitute = await fixture(t);
  await writeFile(join(substitute.dir, names.darwin[0]), "substituted");
  await createReceipt(substitute);
  await assert.rejects(verifyReceipt(original), /pinned separately/);
  await assert.rejects(verifyReceipt({ ...substitute, receiptSha256: pinned.receiptSha256 }), /separately pinned/);
});

test("refuses missing, duplicate and tampered checksum rows", async t => {
  const opts = await fixture(t, "win32");
  const { receiptSha256 } = await createReceipt(opts);
  const path = join(opts.dir, "SHA256SUMS");
  const [first, second] = (await readFile(path, "utf8")).trimEnd().split("\n");
  for (const [sums, error] of [[first, /precise receipt inventory/],
    [`${first}\n${first}`, /duplicate/], [`${"0".repeat(64)}${first.slice(64)}\n${second}`, /disagree/],
    [`${first}\n${second}\n${"0".repeat(64)}  ../other`, /Invalid/]]) {
    await writeFile(path, sums + "\n");
    await assert.rejects(verifyReceipt({ ...opts, receiptSha256 }), error);
  }
});

test("does not overwrite a prior receipt or follow a named symlink", {
  skip: process.platform === "win32" && "creating symlink requires host privileges",
}, async t => {
  const opts = await fixture(t, "win32");
  await createReceipt(opts);
  await assert.rejects(createReceipt(opts), /Unexpected file/);
  await rm(join(opts.dir, "release-receipt.json"));
  await rm(join(opts.dir, "SHA256SUMS"));
  const [first, second] = names.win32;
  await rm(join(opts.dir, second));
  await symlink(first, join(opts.dir, second));
  await assert.rejects(createReceipt(opts), /non-symlink/);
});

test("fails closed on incomplete candidate, wrong architecture name and duplicate format aliases", async t => {
  const opts = await fixture(t, "linux");
  const match = join(opts.dir, names.linux[0]);
  await writeFile(join(opts.dir, "DUYA-0.1.0-aarch64.AppImage"), "duplicate format");
  await assert.rejects(createReceipt(opts), /Multiple artifacts/);
  await rm(join(opts.dir, "DUYA-0.1.0-aarch64.AppImage"));
  await rename(match, join(opts.dir, "DUYA-0.1.0-x86_64.AppImage"));
  await assert.rejects(createReceipt(opts), /Missing artifact/);
});

test("consumes existing Linux static inspection receipt without rewriting its checksums", async t => {
  const opts = await fixture(t, "linux");
  const artifacts = [];
  for (const [i, format] of ["AppImage", "deb", "rpm", "cli"].entries()) {
    const name = names.linux[i];
    const content = await readFile(join(opts.dir, name));
    artifacts.push({ name, format, size: content.length, sha256: hash(content),
      files: { "resources/bin/duya-kerneld": { size: 72, sha256: "f".repeat(64) } } });
  }
  const linux = JSON.stringify({ commit, platform: "linux", architecture: "arm64", version,
    level: "static-artifact-parity-only", artifacts }, null, 2) + "\n";
  await writeFile(join(opts.dir, "linux-arm64-manifest.json"), linux);
  const checksums = artifacts.map(row => `${row.sha256}  ${row.name}\n`).join("");
  await writeFile(join(opts.dir, "SHA256SUMS"), checksums);
  const result = await verifyReceipt({ ...opts, linuxManifest: true, receiptSha256: hash(linux) });
  assert.equal(result.artifactCount, 4);
  assert.equal(await readFile(join(opts.dir, "linux-arm64-manifest.json"), "utf8"), linux);
  assert.equal(await readFile(join(opts.dir, "SHA256SUMS"), "utf8"), checksums);
});
