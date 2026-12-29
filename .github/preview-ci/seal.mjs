import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";

const upstream = "https://github.com/FiloSottile/age/releases/download/v1.4.0/";
const binaries = {
  "darwin-x64": ["darwin-amd64.tar.gz", 19402088, "1e85787809b37cd1917f67029f47f47ee9c9940545beb1f60e08ee5feac3fade"],
  "darwin-arm64": ["darwin-arm64.tar.gz", 18128277, "4df1e454ac5385da12332df159e74c1c834cd59aac80dc084d0dcac3a9ce4876"],
  "linux-x64": ["linux-amd64.tar.gz", 19429511, "63d2f666efd5456eff86c956449ecb322f2b6eb6c5a5af4714ebb318650867cd"],
  "linux-arm64": ["linux-arm64.tar.gz", 17791351, "2d6f8a8c3eb30f365103993601a71fce71e57eeccf6a4c43c42192f899eab436"],
  "win32-x64": ["windows-amd64.zip", 20272849, "127128b0b996b289f83515cf623665c720260cbfbb3546fbf5954e5f50b7b45f"],
  "win32-arm64": ["windows-arm64.zip", 18487701, "30ba340886f9841ba92b6b53c486356ba80d6f8646894e7397cce73d7b5d22a3"],
};
const read = f => JSON.parse(fs.readFileSync(f, "utf8"));
const sha = b => createHash("sha256").update(b).digest("hex");
const regular = f => { const s = fs.lstatSync(f); assert(s.isFile() && !s.isSymbolicLink() && s.size > 0); return s; };
const run = (exe, args, opts = {}) => execFileSync(exe, args, { ...opts, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
const prefix = Buffer.from("age-encryption.org/v1\n");

async function getAge(temp, lane, tar) {
  const [suffix, size, digest] = binaries[lane];
  const tool = fs.mkdtempSync(path.join(temp, "duya-age-"));
  const name = "age-v1.4.0-" + suffix;
  const archive = path.join(tool, name);
  const url = upstream + name;
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  assert(response.ok && response.body, "Age CLI download failed");
  assert(["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"]
    .includes(new URL(response.url).hostname), "Unexpected age download host");
  const parts = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.length;
    assert(total <= size, "Age archive too large");
    parts.push(chunk);
  }
  const bytes = Buffer.concat(parts);
  assert(total === size && sha(bytes) === digest, "Official pinned age archive hash mismatch");
  fs.writeFileSync(archive, bytes, { flag: "wx", mode: 0o600 });
  const leaf = process.platform === "win32" ? "age.exe" : "age";
  const binary = run(tar, ["-xOf", "./" + name, "age/" + leaf], { cwd: tool, maxBuffer: 32 << 20 });
  const executable = path.join(tool, leaf);
  assert(binary.length > 0);
  fs.writeFileSync(executable, binary, { flag: "wx", mode: 0o700 });
  assert.equal(run(executable, ["--version"], { cwd: tool }).toString().trim(), "v1.4.0");
  return executable;
}
function names(version, platform, arch) {
  const stem = "DUYA-" + version + "-";
  const cli = "duya-cli-" + version + "-" + platform + "-" + arch + ".tar.gz";
  if (platform === "win32") return ["DUYA.Setup." + version + "." + arch + ".exe",
    "duya-cli-v" + version + "-win-" + arch + ".tar.gz"];
  if (platform === "darwin") return [stem + arch + ".dmg", stem + arch + ".zip", cli];
  return [stem + (arch === "x64" ? "amd64" : "arm64") + ".deb", stem + (arch === "x64" ? "x86_64" : "aarch64") + ".rpm", cli];
}
function childOK(child, label) {
  return new Promise((resolve, reject) => {
    child.once("error", () => reject(new Error("Could not start " + label)));
    child.once("close", (code, signal) =>
      code === 0 ? resolve() : reject(new Error(label + " failed (" + (code ?? signal) + ")")));
  });
}
async function main() {
  const lock = read(new URL("./preview-lock.json", import.meta.url));
  const lane = process.platform + "-" + process.arch;
  assert.equal(process.env.GITHUB_REPOSITORY, lock.repo);
  assert.equal(process.env.GITHUB_REF, lock.ref);
  assert.equal(process.env.GITHUB_RUN_ATTEMPT, "1");
  assert.equal(process.env.BUILD_PLATFORM + "-" + process.env.BUILD_ARCH, lane);
  assert(binaries[lane] && /^age1pq1[0-9a-z]+$/.test(lock.recipient));
  const temp = process.env.RUNNER_TEMP;
  assert(temp && path.isAbsolute(temp));
  const raw = path.join(temp, "duya-preview-assets");
  assert(fs.lstatSync(raw).isDirectory() && !fs.lstatSync(raw).isSymbolicLink());
  const payload = names(lock.version, process.platform, process.arch).sort();
  const expected = [...payload, "candidate.json", "SHA256SUMS"].sort();
  assert.deepEqual(fs.readdirSync(raw).sort(), expected);
  for (const name of expected) regular(path.join(raw, name));
  const receipt = read(path.join(raw, "candidate.json"));
  for (const [key, val] of Object.entries({ commit: lock.commit, tree: lock.tree, platform: process.platform,
    arch: process.arch, run: process.env.GITHUB_RUN_ID, attempt: "1", controlCommit: process.env.GITHUB_SHA,
    kind: "ENCRYPTED_STAGING_PACKAGE_ONLY", nativeAcceptance: "NOT_RUN", promotionEligible: false })) {
    assert.equal(receipt[key], val);
  }
  assert.deepEqual(receipt.files.map(x => x.name), payload);
  const tar = process.platform === "win32" ? path.join(process.env.SystemRoot, "System32", "tar.exe") : "tar";
  const age = await getAge(temp, lane, tar);
  const encrypted = path.join(temp, "duya-preview-sealed");
  fs.mkdirSync(encrypted, { mode: 0o700 });
  const target = path.join(encrypted, "lane.tar.age");
  const archiver = spawn(tar, ["-cf", "-", "-C", raw, ...expected], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  const encryptor = spawn(age, ["--encrypt", "--recipient", lock.recipient, "--output", target],
    { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
  try {
    await Promise.all([childOK(archiver, "tar"), childOK(encryptor, "age"), pipeline(archiver.stdout, encryptor.stdin)]);
    assert.deepEqual(fs.readdirSync(encrypted), ["lane.tar.age"]);
    const st = regular(target);
    assert(st.size > 4096);
    const fh = fs.openSync(target, "r");
    try {
      const magic = Buffer.alloc(prefix.length);
      assert(fs.readSync(fh, magic) === prefix.length && magic.equals(prefix), "Not a valid age format header");
    } finally { fs.closeSync(fh); }
    console.log("Encrypted one " + lane + " package bundle. No plaintext is eligible for Actions upload.");
  } catch (e) {
    archiver.kill(); encryptor.kill();
    // Linux/Windows hosted job workspace is ephemeral. Failed jobs cannot upload.
    throw e;
  }
}
await main();
