// Exercise the shipped single-file Coding program and real Linux Kernel with synthetic data only.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ensureLocalHost } from "@duya/client/host";
import { createLocalWorkspaceBinding } from "@duya/client";
import { isolatedCodingSpec } from "@duya/agent-coding/isolation";

const root = await mkdtemp(join(tmpdir(), "duya-code-mode-isolated-"));
const workspace = join(root, "workspace");
let host;
let resultSeen = false, advertised = false;
const sample = "CODE-MODE-ISOLATED-FIXTURE";
const server = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { messages, tools } = JSON.parse(Buffer.concat(chunks));
    const results = messages.filter(msg => msg.role === "tool");
    advertised ||= tools?.some(tool => tool.function?.name === "code_mode");
    resultSeen ||= results.some(msg => JSON.stringify(msg.content).includes("found"));
    const delta = results.length ? { role: "assistant", content: "Fixture finished." } : {
      role: "assistant", tool_calls: [{ index: 0, id: "fixture-code", type: "function",
        function: { name: "code_mode", arguments: JSON.stringify({
          code: `const result = await tools.call("builtin:read", {path: "/workspace/sample.txt"});
return {found: JSON.stringify(result).includes("${sample}")};`,
        }) } }],
    };
    const emit = (d, finish_reason) => res.write("data: " + JSON.stringify({
      id: "code-mode-fixture", object: "chat.completion.chunk", choices: [{ index: 0, delta: d, finish_reason }],
    }) + "\n\n");
    res.writeHead(200, { "content-type": "text/event-stream" });
    emit(delta, null);
    emit({}, results.length ? "stop" : "tool_calls");
    res.end("data: [DONE]\n\n");
  } catch { res.writeHead(500).end(); }
});
try {
  await mkdir(workspace);
  await writeFile(join(workspace, "sample.txt"), sample + "\n");
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const spec = isolatedCodingSpec(await readFile(new URL("../agents/coding/dist/engine/isolated.bundle.gz", import.meta.url)));
  host = await ensureLocalHost({ dataDir: join(root, "host"), ephemeral: true, sandbox: "enforce",
    allowStdioMcp: false, profiles: [{ id: "default", protocol: "openai", upstreamModel: "fixture",
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "local-fixture" }] });
  const c = host.client;
  await c.harnesses.register("coding-isolated-code-mode-smoke", spec);
  const grant = (resource_pattern, actions) => ({ resource_pattern, actions, policy: "allow", constraints: {}, expires_at_ms: null });
  const { actor_id } = await c.actors.spawn({
    harness_spec: { type: "template", name: "coding-isolated-code-mode-smoke" },
    environment: createLocalWorkspaceBinding(workspace, "workspace"),
    mounts: [{ virtual_path: "/workspace", host_path: workspace, mode: "read_only" }],
    grants: [grant("/fs", ["read", "stat", "readdir"]), grant("/models/default", ["complete"])],
    metadata: { protocol: "duya.coding/v1" }, idempotency_key: "fixture-session",
  });
  await c.channels.send({ actor_id, priority: "normal", idempotency_key: "fixture-input",
    payload: { kind: "user_msg", content: [{ type: "text", text: "Read the isolated fixture." }] } });
  let outer;
  let entries = [];
  for (let attempt = 0; attempt < 100; attempt++) {
    ({ entries } = await c.actors.entries({ actor_id, after_seq: 0, limit: 100 }));
    outer = entries.find(e => e.kind === "conversation.tool_result" && e.data.toolName === "code_mode");
    if (outer) break;
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  assert.ok(advertised, "The packaged Coding Actor did not advertise Code Mode.");
  assert.deepEqual([outer?.data.ok, outer?.data.output?.value?.found, outer?.data.output?.completed_calls],
    [true, true, 1], JSON.stringify(outer?.data ?? entries.map(e => e.kind)));
  assert.equal(entries.filter(e => e.kind === "codemode.invocation.completed").length, 1);
  assert.ok(!entries.some(e => e.kind === "codemode.failed"));
  for (let i = 0; !resultSeen && i < 30; i++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.ok(resultSeen, "The outer result did not reach the fixture model.");
  console.log("PASS packaged Coding bundle → real Kernel sandbox → Code Mode Worker/WASM → built-in read → outer result.");
} finally {
  try { await host?.dispose(); } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
}
