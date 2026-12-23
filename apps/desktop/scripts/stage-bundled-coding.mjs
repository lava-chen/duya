import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspectLocalHarnessArtifact } from "@duya/plugin/node";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const staging = join(repo, "apps/desktop/dist-electron/bundled-plugins");
await mkdir(staging, {recursive:true});
const tmp = await mkdtemp(join(dirname(staging), ".duya-bundle-"));
const destination = join(staging, "coding");
try {
  const artifact = join(tmp,"coding");
  execFileSync(process.execPath, [
    join(repo,"scripts/build-harness-artifact.mjs"),
    join(repo,"agents/coding"),
    artifact,
  ], {cwd:repo,stdio:"inherit"});
  const {manifest,integrity} = inspectLocalHarnessArtifact(artifact);
  assert.equal(manifest.id,"builtin:duya-coding");
  assert.equal(manifest.agent?.harnessName,"duya-coding");
  assert.equal(manifest.agent?.protocol?.id,"duya.coding/v1");
  assert.equal(manifest.agent?.version,manifest.version);
  assert.equal(manifest.agent?.entrypoint?.args[0],"./harness.mjs");
  await rm(destination,{recursive:true,force:true});
  await rename(artifact,destination);
  await writeFile(join(tmp,"index.json"),JSON.stringify([{
    id:manifest.id,version:manifest.version,harnessName:manifest.agent.harnessName,
    protocol:manifest.agent.protocol.id, integrity,
    directory:"coding",
  }],null,2)+"\n");
  await rename(join(tmp, "index.json"), join(staging, "index.json"));
  console.log("Staged verified Coding Harness:", integrity);
} finally {
  await rm(tmp,{recursive:true,force:true});
}
