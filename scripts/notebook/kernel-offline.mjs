import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { notebookModelGrants } from "@duya/agent-notebook";
import { preparePluginDev } from "../../apps/desktop/scripts/prepare-plugin-dev.mjs";

if (!process.env.DUYA_KERNELD_BIN && process.env.DUYA_KERNELD) {
  process.env.DUYA_KERNELD_BIN = process.env.DUYA_KERNELD;
}

const scratch = await mkdtemp(join(tmpdir(), "duya-nb-eval-"));
const calls = [];
let host;
async function until(check, what) {
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline) {
    const result = check();
    if (result) return result;
    await delay(20);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

try {
  // Only the upstream reply is simulated. The normal Desktop composition root
  // registers both the actual Notebook Harness and the shared Model Provider.
  await writeFile(join(scratch, "models.json"), JSON.stringify({ profiles: [
    { id: "default", protocol: "anthropic", upstreamModel: "unrelated-default", baseUrl: "https://notebook-fixture.invalid" },
    { id: "notebook-fast", protocol: "anthropic", upstreamModel: "fixture-fast", baseUrl: "https://notebook-fixture.invalid" },
    { id: "writing", protocol: "anthropic", upstreamModel: "fixture-fast", baseUrl: "https://notebook-fixture.invalid" },
    { id: "notebook-slow", protocol: "anthropic", upstreamModel: "fixture-slow", baseUrl: "https://notebook-fixture.invalid" },
  ] }), { mode: 0o600 });
  host = await preparePluginDev({
    dataDir: scratch, socketPath: join(scratch, "kernel.sock"), ephemeral: true,
    mcpServers: [],
    fetchImpl: async (url, init) => {
      assert.equal(new URL(url).hostname, "notebook-fixture.invalid");
      assert.equal(init.method, "POST");
      const body = JSON.parse(init.body);
      calls.push(body);
      assert.equal(body.tool_choice?.name, "submit_review");
      assert.notEqual(body.model, "unrelated-default");
      const input = body.model === "fixture-fast" ? { ops: [
        { expected_text: "snake_case", replacement: "`snake_case`", category: "inline_code", left_ctx: "Use ", right_ctx: " here" },
      ] } : { suggestions: [
        { kind: "inline_draft", line_number: 2, anchor: "//ai conclude", title: "Conclusion",
          note: "Suggested closing line", inline_draft: "The results support the proposal." },
      ] };
      return Response.json({
        content: [{ type: "tool_use", id: "fixture", name: "submit_review", input }],
        stop_reason: "tool_use", usage: { input_tokens: 10, output_tokens: 15 },
      });
    },
  });
  assert(host.registeredHarnesses.includes("duya-notebook"));
  const { resources } = await host.client.resources.list("/models/");
  for (const id of ["default", "notebook-fast", "notebook-slow"]) {
    assert(resources.some(({ resource, action }) => resource === `/models/${id}` && action === "complete"), `missing ${id}`);
  }
  // Use the same creation path and exact grants as Notebook's Enable AI flow.
  const { actor_id } = await host.sessions.createSession({
    harnessSpec: { type: "template", name: "duya-notebook" },
    protocol: "duya.notebook/v1",
    grants: notebookModelGrants(),
    metadata: { title: "Notebook writing assistance" },
    idempotencyKey: `notebook:${randomUUID()}`,
  });
  const events = [];
  await host.client.journal.watch({ actor_id, from_seq: 0, include_ephemeral: false, include_children: false }, { onEvent: event => events.push(event) });
  async function audit(tier, snapshot, profile) {
    const request_id = randomUUID();
    await host.client.channels.send({ actor_id, priority: "normal", idempotency_key: request_id,
      payload: { type: "editor.audit", request_id, tier, ...(profile && { model_profile: profile }), doc_id: "fixture", rev: 1, title: "Fixture", line: 1, protected_terms: [], snapshot } });
    return until(() => events.find(event => event.event_type === "notebook.audit.completed" && event.payload.request_id === request_id)?.payload, `${tier} audit`);
  }
  const fast = await audit("fast", "Use snake_case here");
  assert.equal(fast.patch?.tier, "L1_SILENT", `fast=${JSON.stringify(fast)}, calls=${calls.length}, events=${events.map(event => event.event_type)}`);
  assert.equal(fast.patch.edits[0].replacement, "`snake_case`");
  const slow = await audit("slow", "Overview\n//ai conclude");
  assert.equal(slow.patch, undefined);
  assert.equal(slow.suggestions[0]?.draft, "The results support the proposal.");
  assert.deepEqual(calls.map(call => call.model), ["fixture-fast", "fixture-slow"]);
  assert.equal(calls[1].system[0].cache_control?.type, "ephemeral");
  // A caller cannot redirect an audit to a mounted profile outside that actor's grants.
  assert.equal((await audit("fast", "Use another_identifier here", "writing")).unavailable, true);
  assert.equal(calls.length, 2);
  const { actor_id: selectedActor } = await host.sessions.createSession({
    harnessSpec: { type: "template", name: "duya-notebook" }, protocol: "duya.notebook/v1",
    grants: notebookModelGrants({ fast: "writing", slow: "writing" }),
    idempotencyKey: `notebook:${randomUUID()}`,
  });
  await host.client.journal.watch({ actor_id: selectedActor, from_seq: 0, include_ephemeral: false, include_children: false },
    { onEvent: event => events.push(event) });
  const selectedRequestId = randomUUID();
  await host.client.channels.send({ actor_id: selectedActor, priority: "normal", idempotency_key: selectedRequestId,
    payload: { type: "editor.audit", request_id: selectedRequestId, tier: "fast", model_profile: "writing",
      doc_id: "fixture", rev: 1, title: "Fixture", line: 1, protected_terms: [], snapshot: "Use snake_case here" } });
  const selected = await until(() => events.find(event =>
    event.event_type === "notebook.audit.completed" && event.payload.request_id === selectedRequestId)?.payload, "selected profile audit");
  assert.equal(selected.patch?.edits[0].replacement, "`snake_case`");
  assert.equal(calls.length, 3);
  await host.client.resources.unregisterProvider("/models/");
  assert.equal((await audit("fast", "Use another_identifier here")).unavailable, true);
  assert.equal(calls.length, 3);
  process.stdout.write("Notebook → Kernel → shared Model Provider: fast patch, slow suggestion, distinct routes and offline fallback passed.\n");
} finally {
  try { await host?.dispose(); }
  finally { await rm(scratch, { recursive: true, force: true }); }
}
