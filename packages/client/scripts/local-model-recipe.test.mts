import assert from "node:assert/strict";
import { test } from "node:test";
import { parseModelRecipe, parseRuntimePackage } from "../src/host/local-models/recipe.ts";

const weight = { path: "test.gguf", bytes: 12, sha256: "a".repeat(64) };
const recipe = {
  kind: "model-recipe", schemaVersion: 1, id: "test", version: "1.0.0", name: "Test",
  author: "Unit test", license: "Apache-2.0",
  source: { repository: "owner/model", revision: "b".repeat(40) },
  weights: { ...weight, format: "gguf" },
  runtime: { id: "llama-server", version: "1.0.0" },
  capability: { modelId: "test", contextLimit: 8192, tools: false, reasoning: false },
};
const runtimePackage = {
  kind: "model-runtime", schemaVersion: 1, id: "llama-server", version: "1.0.0",
  target: { os: "linux", arch: "x64", accelerator: "cuda" },
  distribution: { url: "https://example.test/runtime.tar", artifact: { ...weight, path: "runtime.tar" } },
  launchPreset: "llama-server", executable: "bin/llama-server",
};

test("parses a version-pinned Recipe and separately versioned Runtime", () => {
  assert.deepEqual(parseModelRecipe(recipe), recipe);
  assert.deepEqual(parseRuntimePackage(runtimePackage), runtimePackage);
});

test("rejects moving revisions and incomplete artifact identity", () => {
  assert.throws(() => parseModelRecipe({ ...recipe, source: { ...recipe.source, revision: "main" } }));
  assert.throws(() => parseModelRecipe({ ...recipe, weights: { ...recipe.weights, bytes: 0 } }));
  assert.throws(() => parseModelRecipe({ ...recipe, weights: { ...recipe.weights, sha256: "unknown" } }));
});

test("rejects traversal, percent escaped paths, and platform separators", () => {
  for (const path of ["bin/../server", "bin/%2e%2e/server", "C:/server", "bin\\server", "/bin/server"]) {
    assert.throws(() => parseRuntimePackage({ ...runtimePackage, executable: path }));
  }
});

test("rejects unknown and embedded launch commands at every layer", () => {
  assert.throws(() => parseRuntimePackage({ ...runtimePackage, launchPreset: "bash" }));
  assert.throws(() => parseRuntimePackage({ ...runtimePackage, command: ["sh", "-c", "echo bad"] }));
  assert.throws(() => parseModelRecipe({ ...recipe, runtime: { ...recipe.runtime, argv: ["serve"] } }));
});

test("runtime sources cannot be HTTP or include embedded credentials or tracking", () => {
  for (const url of ["http://example.test/demo", "https://user:pass@example.test/demo",
    "https://example.test/demo?secret=1", "https://example.test/demo#fragment"]) {
    assert.throws(() => parseRuntimePackage({ ...runtimePackage,
      distribution: { ...runtimePackage.distribution, url } }));
  }
});
