import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { nativeKernelFilename, requireNativeKernelTarget } from "./native-kernel-target.mjs";

export const NATIVE_KERNEL_RECEIPT = "kernel-candidate.json";
const FULL_GIT_HASH = /^[a-f0-9]{40}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;

function git(root, ...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Bind the build-side receipt to an explicit clean product checkout, never to workflow GITHUB_SHA. */
export function checkedCandidateSource(root, { commit, tree }) {
  if (!FULL_GIT_HASH.test(commit ?? "") || !FULL_GIT_HASH.test(tree ?? "")) {
    throw new Error("Expected explicit full product commit and tree pins");
  }
  const actualCommit = git(root, "rev-parse", "HEAD");
  const actualTree = git(root, "rev-parse", "HEAD^{tree}");
  if (actualCommit !== commit || actualTree !== tree || git(root, "status", "--porcelain=v1")) {
    throw new Error("Product checkout is dirty or does not match candidate commit/tree");
  }
  return { commit: actualCommit, tree: actualTree };
}

export function candidatePins(env = process.env) {
  return { commit: env.DUYA_CANDIDATE_SHA, tree: env.DUYA_CANDIDATE_TREE };
}

async function digest(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size <= 0) throw new Error("Expected a nonempty regular native Kernel file");
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  if (bytes !== stat.size) throw new Error("Native Kernel file size changed while reading");
  return { bytes, sha256: hash.digest("hex") };
}

export async function verifyCandidateKernel(directory, { platform, arch, commit, tree }) {
  const file = nativeKernelFilename(platform);
  const receiptPath = join(directory, NATIVE_KERNEL_RECEIPT);
  const stat = lstatSync(receiptPath);
  if (!stat.isFile() || stat.size > 16_384) throw new Error("Invalid native Kernel candidate receipt");
  const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  if (receipt?.schema !== 1 || receipt.file !== file || receipt.platform !== platform || receipt.arch !== arch ||
      !FULL_GIT_HASH.test(commit ?? "") || !FULL_GIT_HASH.test(tree ?? "") ||
      receipt.sourceCommit !== commit || receipt.sourceTree !== tree ||
      !SHA256.test(receipt.sha256 ?? "") || !Number.isSafeInteger(receipt.bytes) || receipt.bytes < 1) {
    throw new Error("Native Kernel candidate receipt does not match file, target, or product source");
  }
  const binary = join(directory, file);
  requireNativeKernelTarget(binary, platform, arch);
  const actual = await digest(binary);
  if (actual.bytes !== receipt.bytes || actual.sha256 !== receipt.sha256) {
    throw new Error("Native Kernel bytes do not match candidate receipt");
  }
  return { receipt, binary };
}

/** Record exact binary bytes from an already trusted build, not a source attestation or signature. */
export async function stageCandidateKernel({ root, source, output, platform, arch, commit, tree }) {
  const pinned = checkedCandidateSource(root, { commit, tree });
  const file = nativeKernelFilename(platform);
  if (resolve(source) === resolve(output, file)) throw new Error("Source must not be the staging destination");
  const input = await digest(source);
  requireNativeKernelTarget(source, platform, arch);
  await mkdir(dirname(output), { recursive: true });
  const tmp = await mkdtemp(join(dirname(output), ".duya-kernel-stage-"));
  try {
    const binary = join(tmp, file);
    await copyFile(source, binary);
    const receipt = { schema: 1, sourceCommit: pinned.commit, sourceTree: pinned.tree, platform, arch, file, ...input };
    await writeFile(join(tmp, NATIVE_KERNEL_RECEIPT), JSON.stringify(receipt, null, 2) + "\n");
    await verifyCandidateKernel(tmp, { platform, arch, commit, tree });
    checkedCandidateSource(root, { commit, tree });
    await mkdir(output, { recursive: true });
    await rm(join(output, NATIVE_KERNEL_RECEIPT), { force: true });
    await rm(join(output, nativeKernelFilename(platform === "win32" ? "linux" : "win32")), { force: true });
    await rename(binary, join(output, file));
    await rename(join(tmp, NATIVE_KERNEL_RECEIPT), join(output, NATIVE_KERNEL_RECEIPT));
    return receipt;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
