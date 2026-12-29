import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const control = fileURLToPath(new URL("../../", import.meta.url));
const lock = JSON.parse(fs.readFileSync(new URL("./preview-lock.json", import.meta.url), "utf8"));
const sha = /^[0-9a-f]{64}$/;
const hexOID = /^[0-9a-f]{40}$/;
const lanes = ["linux-x64", "linux-arm64"];
const hash = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const json = file => JSON.parse(fs.readFileSync(file, "utf8"));
const save = (file, object) => fs.writeFileSync(file, JSON.stringify(object, null, 2) + "\n", { flag: "wx" });
const isFile = file => { try { return fs.lstatSync(file).isFile(); } catch { return false; } };
const requireFile = file => assert(isFile(file) && fs.statSync(file).size > 0, "Missing or empty file: " + file);
const makeNew = dir => fs.mkdirSync(dir);
const run = (program, args, cwd) => {
  const label = path.basename(program);
  // Child output is not public evidence. Do not echo arbitrary toolchain output.
  const out = spawnSync(program, args, { cwd, env: process.env, stdio: "ignore", windowsHide: true });
  if (out.error) throw new Error("Could not launch build tool: " + label);
  assert.equal(out.status, 0, label + " failed (exit=" + (out.status ?? out.signal) + ")");
};
const read = (program, args, cwd) => execFileSync(program, args, { cwd, env: process.env, stdio: "pipe", encoding: "utf8", windowsHide: true }).trim();

function checkLock() {
  assert.equal(process.env.GITHUB_REPOSITORY, "lava-chen/duya");
  assert.equal(process.env.GITHUB_REF, lock.ref);
  assert.equal(process.env.GITHUB_EVENT_NAME, "push");
  assert.equal(process.env.GITHUB_RUN_ATTEMPT, "1");
  const event = json(process.env.GITHUB_EVENT_PATH);
  assert.equal(event.repository.private, false);
  assert.equal(event.repository.full_name, "lava-chen/duya");
  assert.equal(event.ref, lock.ref);
  assert.equal(event.created, true);
  assert.equal(event.deleted, false);
  assert.equal(event.forced, false);
  assert.equal(event.before, "0".repeat(40));
  assert.match(process.env.GITHUB_SHA, hexOID);
  assert.equal(event.after, process.env.GITHUB_SHA);
  assert.equal(read("git", ["rev-parse", "HEAD"], control), process.env.GITHUB_SHA);
  assert.equal(read("git", ["show", "-s", "--format=%P", "HEAD"], control), lock.commit);
  const expectedControlPaths = [
    ".github/preview-rpm/package.mjs",
    ".github/preview-rpm/preview-lock.json",
    ".github/preview-rpm/seal.mjs",
    ".github/workflows/preview-rpm-bc748b7.yml",
  ];
  const actualControlPaths = read("git", ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD^", "HEAD"], control);
  assert.deepEqual(actualControlPaths.split(/\r?\n/).sort(), expectedControlPaths);
  assert.equal(lock.schema, 1);
  assert.equal(lock.repo, "lava-chen/duya");
  for (const name of ["commit", "tree", "sourceParent", "releaseBase"]) assert.match(lock[name], hexOID);
  for (const name of ["cargoLock", "npmLock"]) assert.match(lock[name], sha);
  for (const name of ["version", "node", "rust"]) assert.match(lock[name], /^\d+\.\d+\.\d+$/);
}
function name(arch) {
  return "DUYA-Preview-" + lock.version + "-" + (arch === "arm64" ? "aarch64" : "x86_64") + ".rpm";
}
function checkSource(root) {
  assert.equal(read("git", ["rev-parse", "HEAD"], root), lock.commit);
  assert.equal(read("git", ["rev-parse", "HEAD^{tree}"], root), lock.tree);
  assert.equal(read("git", ["status", "--porcelain=v1"], root), "");
  assert.equal(hash(path.join(root, "kernel/Cargo.lock")), lock.cargoLock);
  assert.equal(hash(path.join(root, "package-lock.json")), lock.npmLock);
}
const record = (dir, name) => {
  const f = path.join(dir, name); requireFile(f);
  return { name, bytes: fs.statSync(f).size, sha256: hash(f) };
};
const epoch = () => String(process.env.GITHUB_RUN_ATTEMPT);
const runID = () => String(process.env.GITHUB_RUN_ID);
const sums = files => files.map(f => f.sha256 + "  " + f.name).join("\n") + "\n";

function checkProductSource(root) {
  checkSource(root);
  assert.equal(read("git", ["show", "-s", "--format=%P", "HEAD"], root), lock.sourceParent);
  assert.equal(read("git", ["show", "-s", "--format=%P", lock.sourceParent], root), lock.releaseBase);
}

async function packageLane() {
  const platform = process.env.BUILD_PLATFORM;
  const arch = process.env.BUILD_ARCH;
  assert(lanes.includes(platform + "-" + arch));
  assert.equal(process.platform, platform);
  assert.equal(process.arch, arch);
  assert.equal(process.version, "v" + lock.node);
  const root = path.resolve(control, "../product");
  const temp = process.env.RUNNER_TEMP;
  const assets = path.join(temp, "duya-preview-assets");
  const target = path.join(temp, "duya-preview-cargo");
  const native = path.join(temp, "duya-preview-native");
  for (const dest of [assets, target, native]) assert(!fs.existsSync(dest), "Expected new scratch path: " + dest);
  checkProductSource(root);
  assert.equal(json(path.join(root, "apps/desktop/package.json")).version, lock.version);
  const npmCli = path.join(path.dirname(process.execPath), "../lib/node_modules/npm/bin/npm-cli.js");
  requireFile(npmCli);
  const npm = (...args) => run(process.execPath, [npmCli, ...args], root);
  const node = (script, ...args) => run(process.execPath, [script, ...args], root);
  const candidateEnv = { DUYA_CANDIDATE_SHA: lock.commit, DUYA_CANDIDATE_TREE: lock.tree, DUYA_BUILD_SOURCE_COMMIT: lock.commit };
  Object.assign(process.env, candidateEnv);
  console.log("Installing locked workspace dependencies and compiling application source");
  npm("ci", "--ignore-scripts", "--no-audit", "--no-fund");
  node("node_modules/electron/install.js");
  npm("run", "-w", "@duya/desktop", "build");
  checkSource(root);
  run("rustup", ["toolchain", "install", lock.rust, "--profile", "minimal"], root);
  const rustInfo = read("rustc", ["+" + lock.rust, "-vV"], root);
  assert(rustInfo.split(/\r?\n/).includes("host: " + (arch === "arm64" ? "aarch64" : "x86_64") + "-unknown-linux-gnu"));
  console.log("Compiling native Kernel");
  run("cargo", ["+" + lock.rust, "build", "--manifest-path", "kernel/Cargo.toml", "--locked",
    "--release", "--target-dir", target, "-p", "kerneld", "--bin", "duya-kerneld"], root);
  checkSource(root);
  const kernelSource = path.join(target, "release", "duya-kerneld");
  const daemon = path.join(native, "duya-kerneld");
  const kernel = await import(pathToFileURL(path.join(root, "scripts/native-kernel-candidate.mjs")).href);
  const kernelReceipt = await kernel.stageCandidateKernel({ root, source: kernelSource,
    output: native, platform, arch, commit: lock.commit, tree: lock.tree });
  node("apps/desktop/scripts/stage-kernel-binary.mjs", "--source", daemon, "--platform", platform, "--arch", arch);
  node("apps/desktop/scripts/stage-bundled-coding.mjs");
  console.log("Packaging one unsigned RPM without executing the product");
  npm("exec", "--offline", "-w", "@duya/desktop", "--", "electron-builder",
    "--config", "electron-builder.preview-rpm.yml", "--linux", "rpm", "--" + arch, "--publish", "never");
  const preview = path.join(root, "apps/desktop/release-preview-rpm");
  const expected = name(arch);
  const publishedOutputs = fs.readdirSync(preview, { withFileTypes: true })
    .filter(entry => !entry.isDirectory() || entry.isSymbolicLink()).map(entry => entry.name).sort();
  assert.deepEqual(publishedOutputs.filter(item => item !== "builder-effective-config.yaml" && item !== "builder-debug.yml"), [expected]);
  const rpm = path.join(preview, expected);
  requireFile(rpm);
  assert.equal(read("rpm", ["-qp", "--qf", "%{NAME}|%{VERSION}|%{ARCH}", rpm], root),
    "duya-desktop-preview|" + lock.version + "|" + (arch === "arm64" ? "aarch64" : "x86_64"));
  const members = read("rpm", ["-qpl", rpm], root).split(/\r?\n/);
  assert(!members.some(item => item.startsWith("/usr/lib/.build-id") || /^\/opt\/DUYA(?:\/|$)/.test(item)));
  for (const member of ["/opt/DUYA-Preview/duya-preview", "/opt/DUYA-Preview/chrome-sandbox",
    "/opt/DUYA-Preview/resources/legal/DUYA-LICENSE.txt", "/opt/DUYA-Preview/resources/legal/PROVIDER-LOGOS-NOTICE.txt",
    "/usr/share/applications/duya-preview.desktop"]) assert(members.includes(member));
  makeNew(assets);
  fs.copyFileSync(rpm, path.join(assets, expected), fs.constants.COPYFILE_EXCL);
  checkSource(root);
  const files = [record(assets, expected)];
  const receipt = { schema: 1, repository: lock.repo, commit: lock.commit, tree: lock.tree,
    version: lock.version, npmLock: lock.npmLock, cargoLock: lock.cargoLock,
    platform, arch, run: runID(), attempt: epoch(), controlCommit: process.env.GITHUB_SHA,
    node: process.version, rust: read("rustc", ["+" + lock.rust, "--version"], root),
    kind: "ENCRYPTED_STAGING_RPM_ONLY", nativeAcceptance: "NOT_RUN", promotionEligible: false,
    finalContainerInspection: "RPM_METADATA_AND_MEMBER_NAMES_ONLY", signing: "UNSIGNED", kernel: kernelReceipt, files };
  save(path.join(assets, "candidate.json"), receipt);
  fs.writeFileSync(path.join(assets, "SHA256SUMS"), sums(files), { flag: "wx" });
}

checkLock();
switch (process.argv[2]) {
  case "plan":
    fs.appendFileSync(process.env.GITHUB_OUTPUT, "product=" + lock.commit + "\nnode=" + lock.node + "\n");
    break;
  case "verify-source": checkProductSource(path.resolve(control, "../product")); break;
  case "package": await packageLane(); break;
  default: throw new Error("Expected plan, verify-source, or package");
}
