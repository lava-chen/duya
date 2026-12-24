import { copyFileSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findNodeLicense } from "../../cli/scripts/package-layout.mjs";
import { candidatePins, checkedCandidateSource, verifyCandidateKernel } from "../../../scripts/native-kernel-candidate.mjs";
import {
  WINDOWS_DAEMON, WINDOWS_BRIDGE, WINDOWS_DESKTOP_WORKER, WINDOWS_RUNTIME_MANIFEST,
  verifyWindowsNativeBuild, verifyWindowsProviderRuntimeManifest,
  verifyWindowsProviderRuntimeParity, writeWindowsProviderRuntimeManifest,
} from "../../../scripts/windows-provider-package.mjs";

const names = { daemon: WINDOWS_DAEMON, bridge: WINDOWS_BRIDGE, node: "node.exe",
  nodeLicense: "NODE-LICENSE", worker: WINDOWS_DESKTOP_WORKER };
const filesIn = dir => Object.fromEntries(Object.entries(names).map(([role, name]) => [role, path.join(dir, name)]));
const manifestIn = dir => path.join(dir, WINDOWS_RUNTIME_MANIFEST);

// Staging accepts only the build controller's pinned Windows Kernel and Provider
// receipts. The existing cross-platform Kernel staging step must already have run.
export async function stageWindowsProviderRuntime({ root, staged, native, arch, pins, node, license, worker }) {
  const { commit, tree } = checkedCandidateSource(root, pins);
  const daemon = path.join(native, WINDOWS_DAEMON);
  const built = await verifyCandidateKernel(native, { platform: "win32", arch, commit, tree });
  const current = await verifyCandidateKernel(staged, { platform: "win32", arch, commit, tree });
  if (built.receipt.sha256 !== current.receipt.sha256) {
    throw new Error("Staged Windows Kernel does not match the native build");
  }
  const nativeBuild = verifyWindowsNativeBuild(daemon, { architecture: arch, commit });
  const files = filesIn(staged);
  rmSync(manifestIn(staged), { force: true });
  for (const [role, source] of Object.entries({ bridge: nativeBuild.bridge, node, nodeLicense: license, worker })) {
    const stat = lstatSync(source);
    if (!stat.isFile() || !stat.size) throw new Error(`Invalid Windows Provider input: ${role}`);
    if (path.resolve(source) !== path.resolve(files[role])) copyFileSync(source, files[role]);
  }
  checkedCandidateSource(root, pins);
  return writeWindowsProviderRuntimeManifest(manifestIn(staged), {
    architecture: arch, commit, files, nativeManifest: nativeBuild.manifest,
  });
}

export function verifyWindowsProviderPack({ staged, packaged, arch, commit }) {
  verifyWindowsProviderRuntimeManifest(manifestIn(staged), {
    architecture: arch, commit, files: filesIn(staged),
  });
  return verifyWindowsProviderRuntimeParity({
    architecture: arch, stagedManifest: manifestIn(staged), packagedManifest: manifestIn(packaged),
    stagedFiles: filesIn(staged), packagedFiles: filesIn(packaged),
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [operation, project, input, arch] = process.argv.slice(2);
  if (!["stage", "verify"].includes(operation) || !project || !input || !["x64", "arm64"].includes(arch)) {
    throw new Error("Expected stage|verify <desktop-project> <native-input-or-packaged-resources> <arch>");
  }
  const root = path.resolve(project, "../..");
  const staged = path.join(project, "dist-electron", "bin");
  const pins = candidatePins();
  if (operation === "stage") {
    if (process.platform !== "win32" || process.arch !== arch) throw new Error("Use the matching native Windows runner");
    checkedCandidateSource(root, pins);
    mkdirSync(staged, { recursive: true });
    const worker = filesIn(staged).worker;
    const { buildPosixProviderWorker } = await import("./build-posix-provider-worker.mjs");
    await buildPosixProviderWorker(worker); // The ASAR-independent CJS bundle is platform-neutral.
    await stageWindowsProviderRuntime({ root, staged, native: input, arch, pins,
      node: process.execPath, license: findNodeLicense(process.execPath, "win32"), worker });
  } else {
    const { commit } = checkedCandidateSource(root, pins);
    verifyWindowsProviderPack({ staged, packaged: path.join(input, "bin"), arch, commit });
  }
}
