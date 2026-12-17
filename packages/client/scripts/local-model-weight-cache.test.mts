import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cacheModelWeights } from "../src/host/local-models/weight-cache.ts";
import { parseModelRecipe } from "../src/host/local-models/recipe.ts";

const payload = "GGUF-test";
const sha256 = createHash("sha256").update(payload).digest("hex");
const revision = "a".repeat(40);
const recipe = parseModelRecipe({
  kind: "model-recipe", schemaVersion: 1, id: "sample", version: "1.0.0", name: "Sample",
  author: "Unit test", license: "Apache-2.0",
  source: { repository: "owner/model", revision }, weights: { path: "data/test.gguf", bytes: payload.length, sha256, format: "gguf" },
  runtime: { id: "llama-server", version: "1.0.0" },
  capability: { modelId: "sample", contextLimit: 4096, tools: false, reasoning: false },
});

test("publishes only verified weights; verifies the cache on reuse", async t => {
  const root = await mkdtemp(join(tmpdir(), "duya-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let transferred = 0;
  const fetchImpl: typeof fetch = async (url, init) => {
    assert.equal(String(url), `https://huggingface.co/owner/model/resolve/${revision}/data/test.gguf`);
    assert.equal(init?.credentials, "omit");
    transferred += 1;
    return new Response(payload);
  };
  const first = await cacheModelWeights(root, recipe, { onProgress(p) { assert.equal(p.totalBytes, payload.length); } }, fetchImpl);
  assert.equal(first.reused, false);
  assert.equal(await readFile(first.file, "utf8"), payload);
  assert.equal((await cacheModelWeights(root, recipe, {}, fetchImpl)).reused, true);
  assert.equal(transferred, 1);
  await writeFile(first.file, "not-gguf!");
  assert.equal((await cacheModelWeights(root, recipe, {}, fetchImpl)).reused, false);
  assert.equal(await readFile(first.file, "utf8"), payload);
  assert.equal(transferred, 2);
  assert.deepEqual(await readdir(root), [`${sha256}.gguf`]);
});

test("failed checksum, oversized response, and HTTP error publish nothing", async t => {
  const root = await mkdtemp(join(tmpdir(), "duya-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const response of [new Response("not-gguf!"), new Response(payload.repeat(2)), new Response(null, { status: 503 })]) {
    await assert.rejects(() => cacheModelWeights(root, recipe, {}, async () => response));
    assert.deepEqual(await readdir(root), []);
  }
});

test("cancelling from a progress notification does not publish the payload", async t => {
  const root = await mkdtemp(join(tmpdir(), "duya-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const abort = new AbortController();
  await assert.rejects(() => cacheModelWeights(root, recipe,
    { signal: abort.signal, onProgress() { abort.abort(); } }, async () => new Response(payload)), { name: "AbortError" });
  assert.deepEqual(await readdir(root), []);
});

test("rejects an unexpected redirect before contacting that origin", async t => {
  const root = await mkdtemp(join(tmpdir(), "duya-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let calls = 0;
  await assert.rejects(() => cacheModelWeights(root, recipe, {}, async (_url, options) => {
    calls += 1;
    assert.equal(options?.redirect, "manual");
    return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:8000/secret" } });
  }), /outside the allowed/);
  assert.equal(calls, 1);
  assert.deepEqual(await readdir(root), []);
});

test("follows the observed Hugging Face regional CDN without credentials", async t => {
  const root = await mkdtemp(join(tmpdir(), "duya-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hosts: string[] = [];
  await cacheModelWeights(root, recipe, {}, async (url, options) => {
    assert.equal(options?.credentials, "omit");
    assert.equal(options?.redirect, "manual");
    hosts.push(new URL(String(url)).hostname);
    return hosts.length === 1
      ? new Response(null, { status: 302, headers: { location: "https://us.aws.cdn.hf.co/test" } })
      : new Response(payload);
  });
  assert.deepEqual(hosts, ["huggingface.co", "us.aws.cdn.hf.co"]);
});
