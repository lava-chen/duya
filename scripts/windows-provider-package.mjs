// Trusted-build receipts for staging the native Windows model provider.
// This is an internal CI provenance/integrity check, not an artifact signature.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { requireWindowsExecutableArch } from "./windows-pe.mjs";

export const WINDOWS_DAEMON = "duya-kerneld.exe";
export const WINDOWS_BRIDGE = "duya-model-provider-bridge.exe";
export const WINDOWS_NATIVE_RECEIPT = "duya-windows-native-build.json";
export const WINDOWS_RUNTIME_MANIFEST = "provider-runtime.json";
export const WINDOWS_DESKTOP_WORKER = "provider-worker.cjs";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const NATIVE_NAMES = { daemon: WINDOWS_DAEMON, bridge: WINDOWS_BRIDGE };
const PE_ROLES = new Set(["daemon", "bridge", "node"]);
const RUNTIME_ROLES = "bridge,daemon,node,nodeLicense,worker";

export function checkedSourceCommit(repoRoot = REPO_ROOT, expected = process.env.GITHUB_SHA) {
  const actual = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot, encoding: "utf8", windowsHide: true,
  }).trim();
  if (!validCommit(actual) || (expected !== undefined && actual !== expected)) {
    throw new Error("Windows provider source checkout does not match the requested commit.");
  }
  return actual;
}

function validCommit(value) {
  return typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
}

function digest(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size === 0) throw new Error(`Expected a nonempty regular file: ${file}`);
  const fd = fs.openSync(file, "r");
  try {
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(128 * 1024);
    let size = 0;
    while (true) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
      size += read;
    }
    if (size !== stat.size) throw new Error(`Size changed while reading Windows runtime file: ${file}`);
    return { bytes: size, sha256: hash.digest("hex") };
  } finally {
    fs.closeSync(fd);
  }
}

function describe({ architecture, commit, files }) {
  if (!["x64", "arm64"].includes(architecture) || !validCommit(commit)) {
    throw new Error("Windows runtime requires an x64/arm64 architecture and exact source commit.");
  }
  const records = {};
  for (const [role, file] of Object.entries(files)) {
    records[role] = digest(file);
    if (PE_ROLES.has(role)) requireWindowsExecutableArch(file, architecture);
  }
  return { schema: 1, architecture, commit, files: records };
}

function writeManifest(destination, manifest) {
  const temp = `${destination}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
    fs.renameSync(temp, destination);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function readManifest(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 16 * 1024) throw new Error(`Invalid Windows runtime receipt: ${file}`);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function assertManifest(file, expected) {
  const actual = readManifest(file);
  if (actual?.schema !== expected.schema || actual?.architecture !== expected.architecture
      || actual?.commit !== expected.commit || !actual.files || Array.isArray(actual.files)
      || Object.keys(actual.files).sort().join(",") !== Object.keys(expected.files).sort().join(",")) {
    throw new Error(`Windows runtime receipt does not match the target architecture, commit, or file roles: ${file}`);
  }
  for (const [role, record] of Object.entries(expected.files)) {
    if (actual.files[role]?.bytes !== record.bytes || actual.files[role]?.sha256 !== record.sha256) {
      throw new Error(`Windows runtime receipt hash/size mismatch for ${role}: ${file}`);
    }
  }
}

export function stampWindowsNativeBuild(directory, { architecture, commit }) {
  const files = Object.fromEntries(Object.entries(NATIVE_NAMES).map(([role, name]) =>
    [role, path.join(directory, name)]));
  const manifest = describe({ architecture, commit, files });
  writeManifest(path.join(directory, WINDOWS_NATIVE_RECEIPT), manifest);
  return manifest;
}

export function verifyWindowsNativeBuild(daemon, { architecture, commit }) {
  if (path.basename(daemon) !== WINDOWS_DAEMON) throw new Error(`Expected native build file ${WINDOWS_DAEMON}.`);
  const directory = path.dirname(daemon);
  const bridge = path.join(directory, WINDOWS_BRIDGE);
  const manifest = describe({ architecture, commit, files: { daemon, bridge } });
  assertManifest(path.join(directory, WINDOWS_NATIVE_RECEIPT), manifest);
  return { bridge, manifest };
}

function requireRuntimeRoles(files) {
  if (Object.keys(files).sort().join(",") !== RUNTIME_ROLES) {
    throw new Error("Windows provider runtime must include daemon, bridge, Node, license, and worker.");
  }
}

export function writeWindowsProviderRuntimeManifest(file, { architecture, commit, files, nativeManifest }) {
  requireRuntimeRoles(files);
  if (nativeManifest?.architecture !== architecture || nativeManifest?.commit !== commit) {
    throw new Error("Windows runtime does not match the native build architecture and source commit.");
  }
  const manifest = describe({ architecture, commit, files });
  for (const role of Object.keys(NATIVE_NAMES)) {
    if (manifest.files[role]?.bytes !== nativeManifest.files[role]?.bytes
        || manifest.files[role]?.sha256 !== nativeManifest.files[role]?.sha256) {
      throw new Error(`Staged Windows ${role} does not match the source build receipt.`);
    }
  }
  writeManifest(file, manifest);
  return manifest;
}

export function verifyWindowsProviderRuntimeManifest(file, { architecture, commit, files }) {
  requireRuntimeRoles(files);
  const manifest = describe({ architecture, commit, files });
  assertManifest(file, manifest);
  return manifest;
}

export function verifyWindowsProviderRuntimeParity({ stagedManifest, packagedManifest, architecture, stagedFiles, packagedFiles }) {
  const { commit } = readManifest(stagedManifest);
  const staged = verifyWindowsProviderRuntimeManifest(stagedManifest, { architecture, commit, files: stagedFiles });
  const packaged = verifyWindowsProviderRuntimeManifest(packagedManifest, { architecture, commit, files: packagedFiles });
  for (const [role, record] of Object.entries(staged.files)) {
    if (packaged.files[role].sha256 !== record.sha256 || packaged.files[role].bytes !== record.bytes) {
      throw new Error(`Packaged Windows provider ${role} does not match staged files.`);
    }
  }
  return packaged;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: {
    "native-dir": { type: "string" },
    arch: { type: "string" },
    commit: { type: "string" },
  } });
  if (!values["native-dir"]) throw new Error("Usage: node scripts/windows-provider-package.mjs --native-dir <fresh Cargo artifacts> --arch <x64|arm64>");
  const commit = checkedSourceCommit(REPO_ROOT, values.commit ?? process.env.GITHUB_SHA);
  stampWindowsNativeBuild(path.resolve(values["native-dir"]), { architecture: values.arch, commit });
}
