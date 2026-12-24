import { createHash } from "node:crypto";
import { createReadStream, lstatSync } from "node:fs";
import { spawnSync } from "node:child_process";

const SHA256 = /^[a-f0-9]{64}$/u;
const SHA1 = /^[a-f0-9]{40}$/u;
const NODE_VERSION = /^v\d+\.\d+\.\d+$/u;
export const NATIVE_VALIDATION_RECEIPT = "native-validation.json";

export function cliPackageProbePolicy(requested, platform, arch) {
  if (!requested) return "default";
  if (platform !== "win32" || !["x64", "arm64"].includes(arch)) {
    throw new Error("--windows-package-only requires a native Windows x64/ARM64 packaging process");
  }
  return "windows-package-only";
}

export function runCliPackageProbe(policy, kind, { daemon, node, cli, cwd, version }, launch = spawnSync) {
  if (!["kernel", "cli"].includes(kind)) throw new Error("Unknown CLI packaging probe");
  if (policy === "windows-package-only" || policy === "posix-package-only") return { status: "NOT_RUN" };
  if (policy !== "default") throw new Error("Unknown CLI packaging probe policy");
  if (kind === "kernel") {
    const result = launch(daemon, ["--version"], { encoding: "utf8" });
    if (result.status !== 0 || !result.stdout?.startsWith("duya-kerneld ")) {
      throw new Error(`Invalid Kernel binary: ${result.error ?? result.stderr ?? daemon}`);
    }
  } else {
    const result = launch(node, [cli, "--version"], { cwd, encoding: "utf8" });
    if (result.status !== 0 || result.stdout?.trim() !== `Duya ${version}`) {
      throw new Error(`Packaged CLI failed its version check: ${result.error ?? result.stderr}`);
    }
  }
  return { status: "PASSED" };
}

export function pinnedWindowsNode(env, actualVersion) {
  const version = env.DUYA_WINDOWS_NODE_VERSION;
  const executableSha256 = env.DUYA_WINDOWS_NODE_SHA256;
  const licenseSha256 = env.DUYA_WINDOWS_NODE_LICENSE_SHA256;
  if (!NODE_VERSION.test(version ?? "") || version !== actualVersion ||
      !SHA256.test(executableSha256 ?? "") || !SHA256.test(licenseSha256 ?? "")) {
    throw new Error("Windows package-only requires matching official Node version/EXE/LICENSE pins");
  }
  return { version, executableSha256, licenseSha256 };
}

async function stableDigest(file) {
  const before = lstatSync(file);
  if (!before.isFile() || before.size <= 0) throw new Error(`Expected a nonempty regular staged file: ${file}`);
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(file)) {
    bytes += chunk.length;
    hash.update(chunk);
  }
  const after = lstatSync(file);
  if (!after.isFile() || bytes !== before.size || after.size !== before.size ||
      after.ino !== before.ino || after.mtimeMs !== before.mtimeMs) {
    throw new Error(`Packaged Windows Node bytes changed during verification: ${file}`);
  }
  return { bytes, sha256: hash.digest("hex") };
}

export async function verifyPackagedWindowsNode({ executable, license }, pins) {
  const node = await stableDigest(executable);
  const nodeLicense = await stableDigest(license);
  if (node.sha256 !== pins.executableSha256 || nodeLicense.sha256 !== pins.licenseSha256) {
    throw new Error("Packaged Windows Node executable or LICENSE does not match its official digest pin");
  }
  return { node, nodeLicense };
}

export function pendingWindowsValidationReceipt({ target, version, nodePins, runtimeManifest, kernelProbe, cliProbe }) {
  const roles = runtimeManifest?.files;
  const roleNames = ["bridge", "daemon", "node", "nodeLicense", "worker"];
  const allRuntimeRolesBound = roles && Object.keys(roles).sort().join(",") === roleNames.join(",") &&
    roleNames.every(role => Number.isSafeInteger(roles[role]?.bytes) && roles[role].bytes > 0 &&
      SHA256.test(roles[role]?.sha256 ?? ""));
  if (target.platform !== "win32" || !["x64", "arm64"].includes(target.arch) ||
      !SHA1.test(target.commit ?? "") || !SHA1.test(target.tree ?? "") ||
      !NODE_VERSION.test(nodePins?.version ?? "") ||
      !SHA256.test(nodePins?.executableSha256 ?? "") || !SHA256.test(nodePins?.licenseSha256 ?? "") ||
      !allRuntimeRolesBound || runtimeManifest?.schema !== 1 || runtimeManifest.architecture !== target.arch ||
      runtimeManifest.commit !== target.commit ||
      runtimeManifest.files?.node?.sha256 !== nodePins.executableSha256 ||
      runtimeManifest.files?.nodeLicense?.sha256 !== nodePins.licenseSha256 ||
      kernelProbe?.status !== "NOT_RUN" || cliProbe?.status !== "NOT_RUN") {
    throw new Error("Cannot mark package-only native validation pending without bound runtime/probe evidence");
  }
  return {
    schema: 1,
    mode: "windows-package-only",
    status: "PENDING_NATIVE_VALIDATION",
    platform: "win32",
    architecture: target.arch,
    sourceCommit: target.commit,
    sourceTree: target.tree,
    version,
    nodeVersion: nodePins.version,
    runtimeRoles: roles,
    probes: {
      kernelVersion: "NOT_RUN",
      packagedCliVersion: "NOT_RUN",
    },
  };
}
