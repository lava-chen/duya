import assert from "node:assert/strict";
import { join } from "node:path";
import { candidatePins, checkedCandidateSource, verifyCandidateKernel } from "../../../scripts/native-kernel-candidate.mjs";
import { repoRoot } from "../../../scripts/workspaces.mjs";

const [resources, projectRoot, platform, arch] = process.argv.slice(2);
assert(resources && projectRoot && platform && arch, "Expected packaged Resources, project path, platform and architecture");
const pins = checkedCandidateSource(repoRoot, candidatePins());
const target = { platform, arch, ...pins };
const staged = await verifyCandidateKernel(join(projectRoot, "dist-electron", "bin"), target);
const packed = await verifyCandidateKernel(join(resources, "bin"), target);
assert.deepEqual(packed.receipt, staged.receipt, "Packaged native Kernel differs from staging");
console.log("Packaged native Kernel matches the pinned staging receipt");
