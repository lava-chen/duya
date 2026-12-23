import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { stageCandidateKernel, candidatePins } from "../../../scripts/native-kernel-candidate.mjs";
import { nativeKernelFilename } from "../../../scripts/native-kernel-target.mjs";
import { repoRoot } from "../../../scripts/workspaces.mjs";

const { values } = parseArgs({ options: {
  source: { type: "string" }, platform: { type: "string" }, arch: { type: "string" },
} });
const platform = values.platform ?? process.platform;
const arch = values.arch ?? process.arch;
const sourceArg = values.source ?? process.env.DUYA_NATIVE_KERNEL;
if (!sourceArg && (platform !== process.platform || arch !== process.arch)) {
  throw new Error("Specify --source for cross-target candidate staging");
}
const source = sourceArg
  ? resolve(process.env.INIT_CWD ?? process.cwd(), sourceArg)
  : join(repoRoot, "kernel", "target", "release", nativeKernelFilename(platform));
const receipt = await stageCandidateKernel({
  root: repoRoot, source, output: join(repoRoot, "apps", "desktop", "dist-electron", "bin"),
  platform, arch, ...candidatePins(),
});
console.log("Staged native Kernel", receipt.platform, receipt.arch, receipt.sha256);
