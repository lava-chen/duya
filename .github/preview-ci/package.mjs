import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { materializeWindowsCliWorkspaces } from "./materialize-windows-cli-workspaces.mjs";

const control = fileURLToPath(new URL("../../", import.meta.url));
const lock = JSON.parse(fs.readFileSync(new URL("./preview-lock.json", import.meta.url), "utf8"));
const sha = /^[0-9a-f]{64}$/;
const hexOID = /^[0-9a-f]{40}$/;
const lanes = ["win32-x64", "win32-arm64", "darwin-x64", "darwin-arm64", "linux-x64", "linux-arm64"];
const hash = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const json = file => JSON.parse(fs.readFileSync(file, "utf8"));
const save = (file, object) => fs.writeFileSync(file, JSON.stringify(object, null, 2) + "\n", { flag: "wx" });
const isFile = file => { try { return fs.lstatSync(file).isFile(); } catch { return false; } };
const requireFile = file => assert(isFile(file) && fs.statSync(file).size > 0, "Missing or empty file: " + file);
const makeNew = dir => fs.mkdirSync(dir);
const opts = cwd => ({ cwd, env: process.env, stdio: "pipe", encoding: "utf8", windowsHide: true });
const run = (program, args, cwd) => {
  const label = path.basename(program);
  // Child output is not public evidence. Do not echo arbitrary toolchain output.
  const out = spawnSync(program, args, { cwd, env: process.env, stdio: "ignore", windowsHide: true });
  if (out.error) throw new Error("Could not launch build tool: " + label);
  assert.equal(out.status, 0, label + " failed (exit=" + (out.status ?? out.signal) + ")");
};
const read = (program, args, cwd) => execFileSync(program, args, opts(cwd)).trim();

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
    ".github/preview-ci/materialize-windows-cli-workspaces.mjs",
    ".github/preview-ci/package.mjs",
    ".github/preview-ci/preview-lock.json",
    ".github/preview-ci/seal.mjs",
    ".github/workflows/preview-70d6c6a-package.yml",
  ];
  const actualControlPaths = read("git", ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD^", "HEAD"], control);
  assert.deepEqual(actualControlPaths.split(/\r?\n/).sort(), expectedControlPaths);
  assert.equal(lock.schema, 1);
  assert.equal(lock.repo, "lava-chen/duya");
  for (const name of ["commit", "tree", "sourceParent", "previewParent", "publicMain"]) assert.match(lock[name], hexOID);
  for (const name of ["cargoLock", "npmLock"]) assert.match(lock[name], sha);
  for (const name of ["version", "node", "rust"]) assert.match(lock[name], /^\d+\.\d+\.\d+$/);
  for (const arch of ["x64", "arm64"]) {
    assert.match(lock.windows[arch].node, sha);
    assert.match(lock.windows[arch].license, sha);
  }
}
function names(platform, arch) {
  const stem = "DUYA-" + lock.version + "-";
  const cli = "duya-cli-" + lock.version + "-" + platform + "-" + arch + ".tar.gz";
  if (platform === "win32") return ["DUYA.Setup." + lock.version + "." + arch + ".exe",
    "duya-cli-v" + lock.version + "-win-" + arch + ".tar.gz"];
  if (platform === "darwin") return [stem + arch + ".dmg", stem + arch + ".zip", cli];
  const arm = arch === "arm64";
  return [stem + (arm ? "arm64" : "amd64") + ".deb", stem + (arm ? "aarch64" : "x86_64") + ".rpm", cli];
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

function pinWindowsCompiler(arch, root) {
  const known = {
    x64: { hostDir: "Hostx64", targetDir: "x64", triple: "x86_64-pc-windows-msvc" },
    arm64: { hostDir: "HostARM64", targetDir: "arm64", triple: "aarch64-pc-windows-msvc" },
  }[arch];
  assert(known, "Unsupported native MSVC architecture");
  assert.equal(process.env.VSCMD_ARG_HOST_ARCH?.toLowerCase(), known.targetDir, "MSVC host mismatch");
  assert.equal(process.env.VSCMD_ARG_TGT_ARCH?.toLowerCase(), known.targetDir, "MSVC target mismatch");
  const configuredRoot = process.env.VCToolsInstallDir;
  assert(configuredRoot && path.isAbsolute(configuredRoot), "Missing absolute MSVC toolchain root");
  const msvcRoot = fs.realpathSync.native(configuredRoot);
  const toolDir = fs.realpathSync.native(path.join(msvcRoot, "bin", known.hostDir, known.targetDir));
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  assert(same(toolDir, path.join(msvcRoot, "bin", known.hostDir, known.targetDir)), "Unexpected MSVC tool directory");
  const tool = name => {
    const file = path.join(toolDir, name);
    requireFile(file);
    assert(same(fs.realpathSync.native(file), file), "MSVC tool resolved outside its declared directory");
    return file;
  };
  const linker = tool("link.exe");
  process.env.Path = toolDir + path.delimiter + (process.env.Path ?? process.env.PATH ?? "");
  for (const name of ["cl.exe", "lib.exe", "link.exe"]) {
    const first = read("where.exe", [name], root).split(/\r?\n/)[0];
    assert(first && same(fs.realpathSync.native(first), tool(name)), "Non-MSVC executable takes precedence: " + name);
  }
  const cargoKey = "CARGO_TARGET_" + known.triple.toUpperCase().replaceAll("-", "_") + "_LINKER";
  process.env[cargoKey] = linker;
  console.log("Pinned MSVC linker for " + known.triple + ": " + linker);
  return known.triple;
}

function checkProductSource(root) {
  checkSource(root);
  assert.equal(read("git", ["show", "-s", "--format=%P", "HEAD"], root), lock.sourceParent);
  assert.equal(read("git", ["show", "-s", "--format=%P", lock.sourceParent], root), lock.previewParent + " " + lock.publicMain);
}

async function packageLane() {
  const platform = process.env.BUILD_PLATFORM;
  const arch = process.env.BUILD_ARCH;
  assert(lanes.includes(platform + "-" + arch));
  assert.equal(process.platform, platform);
  assert.equal(process.arch, arch);
  assert.equal(process.version, "v" + lock.node);
  const win = platform === "win32";
  const root = path.resolve(control, "../product");
  const temp = process.env.RUNNER_TEMP;
  const assets = path.join(temp, "duya-preview-assets");
  const target = path.join(temp, "duya-preview-cargo");
  const cli = path.join(temp, "duya-cli");
  const native = path.join(temp, "duya-preview-native");
  for (const dest of [assets, target, cli, native]) assert(!fs.existsSync(dest), "Expected new scratch path: " + dest);
  checkProductSource(root);
  for (const app of ["desktop", "cli"]) {
    assert.equal(json(path.join(root, "apps", app, "package.json")).version, lock.version);
  }

  const instance = path.dirname(process.execPath);
  const npmCli = path.join(instance, win ? "node_modules/npm/bin/npm-cli.js" : "../lib/node_modules/npm/bin/npm-cli.js");
  requireFile(npmCli);
  const npm = (...args) => run(process.execPath, [npmCli, ...args], root);
  const node = (script, ...args) => run(process.execPath, [script, ...args], root);
  const candidateEnv = { DUYA_CANDIDATE_SHA: lock.commit, DUYA_CANDIDATE_TREE: lock.tree, DUYA_BUILD_SOURCE_COMMIT: lock.commit };
  Object.assign(process.env, candidateEnv);
  const triple = win ? pinWindowsCompiler(arch, root) : null;
  if (win) {
    const pins = lock.windows[arch];
    assert.equal(hash(process.execPath), pins.node);
    assert.equal(hash(path.join(instance, "LICENSE")), pins.license);
    Object.assign(process.env, {
      DUYA_WINDOWS_NODE_VERSION: process.version,
      DUYA_WINDOWS_NODE_SHA256: pins.node,
      DUYA_WINDOWS_NODE_LICENSE_SHA256: pins.license,
    });
    if (arch === "arm64") run("where.exe", ["clang.exe"], root);
  }

  console.log("Installing locked workspace dependencies and compiling application source");
  npm("ci", "--ignore-scripts", "--no-audit", "--no-fund");
  node("node_modules/electron/install.js");
  npm("run", "-w", "@duya/desktop", "build");
  npm("run", "-w", "@duya/cli", "build");
  checkSource(root);
  run("rustup", ["toolchain", "install", lock.rust, "--profile", "minimal"], root);
  if (triple) {
    const rustInfo = read("rustc", ["+" + lock.rust, "-vV"], root);
    assert(rustInfo.split(/\r?\n/).includes("host: " + triple), "Native Rust host does not match pinned MSVC linker");
    run("rustup", ["target", "add", "--toolchain", lock.rust, triple], root);
  }
  const cargoArgs = ["+" + lock.rust, "build", "--manifest-path", "kernel/Cargo.toml", "--locked",
    "--release", "--target-dir", target, ...(triple ? ["--target", triple] : [])];
  console.log("Compiling native Kernel and Windows bridge when applicable");
  run("cargo", [...cargoArgs, "-p", "kerneld", "--bin", "duya-kerneld"], root);
  if (win) run("cargo", [...cargoArgs, "-p", "kernel-windows-provider-bridge", "--bin", "duya-model-provider-bridge"], root);
  checkSource(root);
  const binary = win ? "duya-kerneld.exe" : "duya-kerneld";
  const binaryFolder = path.join(target, ...(triple ? [triple] : []), "release");
  const daemon = path.join(native, binary);
  const kernel = await import(pathToFileURL(path.join(root, "scripts/native-kernel-candidate.mjs")).href);
  const kernelReceipt = await kernel.stageCandidateKernel({ root, source: path.join(binaryFolder, binary),
    output: native, platform, arch, commit: lock.commit, tree: lock.tree });
  if (win) {
    const bridge = "duya-model-provider-bridge.exe";
    fs.copyFileSync(path.join(binaryFolder, bridge), path.join(native, bridge), fs.constants.COPYFILE_EXCL);
    node("scripts/windows-provider-package.mjs", "--native-dir", native, "--arch", arch, "--commit", lock.commit);
  }
  node("apps/desktop/scripts/stage-kernel-binary.mjs", "--source", daemon, "--platform", platform, "--arch", arch);
  node("apps/desktop/scripts/stage-bundled-coding.mjs");
  if (win) node("apps/desktop/scripts/windows-provider-runtime.mjs", "stage", "apps/desktop", native, arch);
  const targetArgs = { win32: ["--win", "nsis"], darwin: ["--mac", "dmg", "zip"], linux: ["--linux", "deb", "rpm"] }[platform];
  // Electron invokes the candidate's afterPack verifier for staged real payload,
  // but the workflow neither installs nor runs the built application.
  console.log("Packaging Desktop and CLI without executing the product");
  npm("exec", "--offline", "-w", "@duya/desktop", "--", "electron-builder",
    "--config", "electron-builder.preview.yml", ...targetArgs, "--" + arch, "--publish", "never");
  npm("run", "-w", "@duya/cli", "package", "--", win ? "--windows-package-only" : "--posix-package-only",
    "--kernel", daemon, "--output", cli);
  const pendingPath = path.join(cli, "native-validation.json");
  requireFile(pendingPath);
  const pending = json(pendingPath);
  assert.equal(pending.status, "PENDING_NATIVE_VALIDATION");
  assert.equal(pending.sourceCommit, lock.commit);
  assert.equal(pending.sourceTree, lock.tree);
  assert.equal(pending.platform, platform);
  assert.equal(pending.architecture, arch);
  assert.deepEqual(pending.probes, { kernelVersion: "NOT_RUN", packagedCliVersion: "NOT_RUN" });

  makeNew(assets);
  const expected = names(platform, arch);
  const cliName = expected.at(-1);
  const preview = path.join(root, "apps/desktop/release-preview");
  for (const name of expected.slice(0, -1)) {
    requireFile(path.join(preview, name));
    fs.copyFileSync(path.join(preview, name), path.join(assets, name), fs.constants.COPYFILE_EXCL);
  }
  if (win) {
    const normalized = materializeWindowsCliWorkspaces(cli, lock.npmLock);
    for (const [staged, source] of [
      ["app/LICENSE", "LICENSE"],
      ["app/packages/client/dist/browser-host/assets/provider-logos/NOTICE.txt", "packages/client/src/browser-host/assets/provider-logos/NOTICE.txt"],
    ]) {
      const packaged = path.join(cli, staged);
      const original = path.join(root, source);
      requireFile(packaged);
      requireFile(original);
      assert.equal(hash(packaged), hash(original), "Staged Windows CLI legal bytes differ: " + staged);
    }
    console.log("Windows CLI workspace archive preparation: " + JSON.stringify(normalized));
    const archive = path.join(assets, cliName);
    node("apps/cli/scripts/archive-windows-package.mjs", cli, archive);
    for (const member of [
      "native-validation.json",
      "app/LICENSE",
      "app/packages/client/dist/browser-host/assets/provider-logos/NOTICE.txt",
      "app/node_modules/@duya-ai/client-sdk/package.json",
    ]) {
      // Stream known regular members; do not install or execute package bytes.
      const result = execFileSync("tar.exe", ["-xOf", "./" + cliName, "duya-cli/" + member], {
        ...opts(assets, true), encoding: "buffer", maxBuffer: 65_536,
      });
      const staged = path.join(cli, member);
      requireFile(staged);
      assert(result.equals(fs.readFileSync(staged)), "Windows CLI archive member differs: " + member);
    }
  } else run("tar", ["-czf", path.join(assets, cliName), "-C", temp, "duya-cli"], root);
  checkSource(root);
  const files = expected.sort().map(n => record(assets, n));
  const nativeBuild = win ? json(path.join(native, "duya-windows-native-build.json")) : null;
  const receipt = { schema: 1, repository: lock.repo, commit: lock.commit, tree: lock.tree,
    version: lock.version, npmLock: lock.npmLock, cargoLock: lock.cargoLock,
    platform, arch, run: runID(), attempt: epoch(), controlCommit: process.env.GITHUB_SHA,
    node: process.version, rust: read("rustc", ["+" + lock.rust, "--version"], root),
    kind: "ENCRYPTED_STAGING_PACKAGE_ONLY", nativeAcceptance: "NOT_RUN", promotionEligible: false,
    finalContainerInspection: "NOT_RUN", kernel: kernelReceipt, nativeBuild, files };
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
