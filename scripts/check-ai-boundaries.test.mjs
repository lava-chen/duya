import assert from "node:assert/strict";
import { test } from "node:test";
import { checkManifest, checkReferences } from "./check-ai-boundaries.mjs";

test("neutral contracts cannot reach providers, runtime, proxy facades, or Node via static and dynamic references", () => {
  const contract = "packages/ai/src/inference/decision/index.ts";
  for (const code of [
    'import type { X } from "../../providers/openai/decision.js";',
    'export { X } from "../../providers/openai/decision.js";',
    'type X = import("../../providers/openai/decision.js").X;',
    'void import("../../providers/openai/decision.js");',
    'import X = require("../../providers/openai/decision.js");',
    'const X = require("../../providers/openai/decision.js");',
    'export * from "../../runtime/inference-api.js";',
    'export * from "@duya/ai/inference";',
    'void import(dynamicModule);',
    'import fs from "node:fs";',
  ]) assert.equal(checkReferences(contract, code).length, 1, code);
  assert.deepEqual(checkReferences(contract, 'import type { T } from "../../core/schema.js";'), []);
});

test("all AI layers deny Client, Harness, agents, and relative escape; runtime may wire existing providers", () => {
  for (const source of ["runtime/model-runtime.ts", "core/schema.ts", "testing/foo.test.ts"]) {
    const f = "packages/ai/src/" + source;
    for (const name of ["@duya/client", "@duya/client/host", "@duya/" + "harness", "@duya-ai/client-sdk", "@duya-ai/harness-sdk", "@duya/agent-coding", "../../../../agents/coding/src/index.js"]) {
      assert.equal(checkReferences(f, `import "${name}";`).length, 1, `${f}: ${name}`);
    }
  }
  assert.equal(checkManifest({ dependencies: { "@duya/client": "x", aliased: "npm:@duya-ai/harness-sdk@^1.0.0" } }).length, 2);
  assert.deepEqual(checkManifest({ dependencies: { "@duya-ai/protocol": "x" } }), []);
  assert.deepEqual(checkReferences("packages/ai/src/runtime/model-runtime.ts", 'export * from "../providers/openai/decision.js";'), []);
});
