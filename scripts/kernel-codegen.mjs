import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const schema = resolve(root, "kernel/protocol/v1/schema.json");
const protocol = resolve(root, "sdk/typescript/packages/protocol");
const pythonTypes = resolve(root, "sdk/python/duya_harness_sdk/protocol_types.py");
const pythonCodegen = resolve(root, "scripts/generate-python-types.mjs");

function generatePython(schemaPath = schema, outPath = pythonTypes, extraArgs = []) {
  const run = spawnSync(process.execPath, [
    pythonCodegen, "--schema", schemaPath, "--out", outPath, ...extraArgs,
  ], { cwd: root, stdio: "inherit" });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error("Python protocol type generation failed");
}

function generate(args = []) {
  const run = spawnSync("cargo", [
    "run", "--locked", "--manifest-path", "kernel/Cargo.toml",
    "-p", "duya-protocol", "--bin", "export_schema", "--", ...args,
  ], { cwd: root, stdio: "inherit" });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error("Rust protocol generation failed");
}

function check() {
  const scratch = mkdtempSync(join(tmpdir(), "duya-protocol-"));
  try {
    const generated = join(scratch, "protocol");
    mkdirSync(join(generated, "generated"), { recursive: true });
    const candidateSchema = join(scratch, "schema.json");
    generate([candidateSchema, generated]);
    const files = (directory) => readdirSync(join(directory, "generated"), { recursive: true })
      .filter(name => name.endsWith(".ts")).sort();
    const expected = files(generated);
    if (JSON.stringify(expected) !== JSON.stringify(files(protocol))) {
      throw new Error("Generated protocol file list differs");
    }
    const pairs = expected.map(name => [
      join(generated, "generated", name), join(protocol, "generated", name),
    ]);
    pairs.push([candidateSchema, schema]);
    for (const name of ["schema.json", "index.d.ts", "index.mjs"]) {
      pairs.push([join(generated, name), join(protocol, name)]);
    }
    for (const [actual, checkedIn] of pairs) {
      if (!readFileSync(actual).equals(readFileSync(checkedIn))) {
        throw new Error("Generated protocol differs at " + checkedIn);
      }
    }
    generatePython(candidateSchema, pythonTypes, ["--check"]);
    console.log("Protocol drift check passed for " + pairs.length + " files + Python types.");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

switch (process.argv.slice(2).join(" ")) {
  case "":
    generate();
    generatePython();
    break;
  case "--check":
    check();
    break;
  default:
    throw new Error("usage: kernel-codegen.mjs [--check]");
}
