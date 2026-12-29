import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../sdk/typescript/packages/", import.meta.url));
for (const [name, expected] of [
  ["protocol", []],
  ["harness-sdk", ["@duya-ai/protocol"]],
  ["client-sdk", ["@duya-ai/protocol"]],
]) {
  const directory = resolve(root, name);
  const manifest = JSON.parse(readFileSync(resolve(directory, "package.json"), "utf8"));
  assert.deepEqual(Object.keys(manifest.dependencies ?? {}).sort(), expected, manifest.name);
  for (const group of [manifest.peerDependencies, manifest.optionalDependencies]) {
    for (const dependency of Object.keys(group ?? {})) {
      assert(expected.includes(dependency), name + " has an undeclared SDK dependency on " + dependency);
    }
  }
  const allowed = new Set(expected);
  for (const file of readdirSync(directory)) {
    if (!file.endsWith(".mjs") && !file.endsWith(".d.ts")) continue;
    const { importedFiles } = ts.preProcessFile(readFileSync(resolve(directory, file), "utf8"), true, true);
    for (const { fileName } of importedFiles) {
      const packageLocal = fileName.startsWith(".") && resolve(directory, fileName).startsWith(directory + sep);
      assert(packageLocal || fileName.startsWith("node:") || allowed.has(fileName) || (name === "client-sdk" && fileName === "@duya-ai/protocol/model-catalog"), file + " imports " + fileName);
    }
  }
  console.log(manifest.name + " dependencies: " + (expected.join(", ") || "(none)"));
}
