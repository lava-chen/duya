import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const temp = mkdtempSync(join(tmpdir(), "duya-package-verification-"));
const names = ["protocol", "harness-sdk", "client-sdk"];
const run = (program, args, cwd = root) => execFileSync(program, args, { cwd, stdio: "inherit" });
try {
  const packs = join(temp, "packs");
  const consumer = join(temp, "consumer");
  mkdirSync(packs);
  mkdirSync(consumer);
  writeFileSync(join(consumer, "package.json"), JSON.stringify({ private: true, type: "module" }));
  const archives = [];
  for (const name of names) {
    const directory = join(root, "sdk/typescript/packages", name);
    run("npm", ["run", "build"], directory);
    run("npm", ["run", "typecheck"], directory);
    const archive = execFileSync("npm", ["pack", "--silent", "--pack-destination", packs], { cwd: directory, encoding: "utf8" }).trim().split("\n").at(-1);
    archives.push(join(packs, archive));
    console.log(`Packed @duya-ai/${name}: ${archive}`);
  }
  run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", ...archives], consumer);
  writeFileSync(join(consumer, "consumer.mjs"), `
import { PROTOCOL_VERSION } from "@duya-ai/protocol";
import { connectHarness, createVirtualFsClient } from "@duya-ai/harness-sdk";
import { connectClient } from "@duya-ai/client-sdk";
import { connectWsClient } from "@duya-ai/client-sdk/ws";
if (!PROTOCOL_VERSION || ![connectHarness, createVirtualFsClient, connectClient, connectWsClient].every(value => typeof value === "function")) throw new Error("SDK exports missing");
console.log("SDK tarball consumer imports passed");
`);
  writeFileSync(join(consumer, "consumer.ts"), `
import { PROTOCOL_VERSION } from "@duya-ai/protocol";
import { connectHarness, type HarnessConnection } from "@duya-ai/harness-sdk";
import { connectClient } from "@duya-ai/client-sdk";
import { connectWsClient } from "@duya-ai/client-sdk/ws";
const version: string = PROTOCOL_VERSION;
const connection: typeof connectHarness = connectHarness;
const uds: typeof connectClient = connectClient;
const ws: typeof connectWsClient = connectWsClient;
export type { HarnessConnection };
void [version, connection, uds, ws];
`);
  run(process.execPath, ["consumer.mjs"], consumer);
  run(process.execPath, [resolve(root, "node_modules/typescript/bin/tsc"), "--noEmit", "--strict", "--skipLibCheck", "--target", "ES2022", "--module", "NodeNext", "consumer.ts"], consumer);
  const pythonDist = join(temp, "python-dist");
  run("python3", ["-m", "build", "--outdir", pythonDist], join(root, "sdk/python"));
  run("python3", ["-m", "venv", join(temp, "venv")]);
  const python = join(temp, "venv/bin/python");
  const wheel = execFileSync("python3", ["-c", "import glob,sys; print(glob.glob(sys.argv[1]+'/*.whl')[0])", pythonDist], { encoding: "utf8" }).trim();
  run(python, ["-m", "pip", "install", "--no-deps", wheel], consumer);
  run(python, ["-c", "from importlib.metadata import version; import duya_harness_sdk; print('duya-sdk', version('duya-sdk'), 'wheel import passed:', duya_harness_sdk.__file__)"], consumer);
  console.log("SDK tarball and Python wheel/sdist verification passed");
} finally {
  rmSync(temp, { recursive: true, force: true });
}
