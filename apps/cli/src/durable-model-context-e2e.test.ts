import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ensureLocalHost, resolveKerneldBinary } from "@duya/client/host";
import { CODING_PROTOCOL_ID, CODING_TRAITS } from "@duya/agent-coding";
import { MODEL_REQUEST, rebuildModelRequest, type DurableModelRequest } from "../../../agents/coding/src/engine/context/durable-request.js";

it.skipIf(!existsSync(resolveKerneldBinary())).each(["settled", "uncertain"] as const)(
  "recovers a %s model effect after the Coding process is killed", async (scenario) => {
  const dir = mkdtempSync(join(tmpdir(), "duya-durable-request-"));
  const dataDir = join(dir, "data");
  const script = join(dir, "crash-once.mjs");
  const marker = join(dir, "crashed");
  const pid = join(dir, "actor.pid");
  const coding = new URL("../../../agents/coding/dist/index.js", import.meta.url).href;
  writeFileSync(script, `
    import { existsSync, writeFileSync } from "node:fs";
    import { runCodingAgent } from ${JSON.stringify(coding)};
    const marker = process.argv[2];
    const recovered = existsSync(marker);
    writeFileSync(process.argv[3], String(process.pid));
    await runCodingAgent({
      systemPrompt: "Original persisted system instructions",
      runtimeNotices: false,
      enableMcp: false,
      enableTodo: false,
      enableQuestion: false,
      enableSubagents: false,
      tools: [],
      adapter: { emitModelDeltas: false },
      extraExtensions: [{
        name: "crash-fixture",
        hooks: {
          beforeModelCall(request) {
            return { ...request, temperature: recovered ? 0.9 : 0.1 };
          },
          beforeCommit(entries) {
            if (!recovered && entries.some(entry => entry.kind === "conversation.assistant_turn")) {
              writeFileSync(marker, "effect already settled");
              process.kill(process.pid, "SIGKILL");
            }
            return entries;
          },
        },
      }],
    });
  `);
  let finishRequest: () => void = () => {};
  const pending = new Promise<void>(resolve => { finishRequest = resolve; });
  const provider = vi.fn<typeof fetch>(async () => {
    if (scenario === "uncertain") {
      const actorPid = Number(readFileSync(pid, "utf8"));
      writeFileSync(marker, "provider was already called");
      process.kill(actorPid, "SIGKILL");
      await pending;
    }
    return new Response(JSON.stringify({
      model: "gpt-4o",
      choices: [{ message: { role: "assistant", content: "Settled before the crash" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 50, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 12 } },
    }), { headers: { "content-type": "application/json" } });
  });
  const host = await ensureLocalHost({
    dataDir, ephemeral: true, sandbox: "disabled",
    fetchImpl: provider,
    profiles: [{ id: "default", protocol: "openai", upstreamModel: "gpt-4o",
      baseUrl: "http://127.0.0.1:9", apiKey: "test" }],
    harnesses: [{ name: "coding-crash-fixture", spec: {
      type: "command", program: process.execPath, args: [script, marker, pid], cwd: dir, env: {},
    } }],
  });
  try {
    const { actor_id: actorId } = await host.sessions.createSession({
      harnessSpec: { type: "template", name: "coding-crash-fixture" },
      protocol: CODING_PROTOCOL_ID, traits: [...CODING_TRAITS],
      grants: [{ resource_pattern: "/models/default", actions: ["complete"], policy: "allow" }],
    });
    const session = await host.sessions.openSession(actorId);
    try {
      await session.send({ kind: "user_msg", content: [{ type: "text", text: "Read the saved result" }] });
      await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 8_000 });
      const { entries } = await vi.waitFor(async () => {
        const result = await host.client.actors.entries({ actor_id: actorId });
        expect(result.entries.some(entry => entry.kind ===
          (scenario === "settled" ? "conversation.assistant_turn" : "coding.model_response"))).toBe(true);
        return result;
      }, { timeout: 12_000, interval: 100 });
      const requests = entries.filter(entry => entry.kind === MODEL_REQUEST);
      expect(requests).toHaveLength(1);
      const request = requests[0]!.data as unknown as DurableModelRequest;
      const rebuilt = rebuildModelRequest(entries, request);
      expect(rebuilt.temperature).toBe(0.1);
      expect(rebuilt.system?.[0]).toMatchObject({ text: "Original persisted system instructions" });
      if (scenario === "settled") {
        expect(entries.find(entry => entry.kind === "conversation.assistant_turn")?.data).toMatchObject({
          modelRequestId: request.requestId,
          content: [{ text: "Settled before the crash" }],
          usage: { outputTokens: 8, cacheReadTokens: 12 },
        });
      } else {
        expect(entries.find(entry => entry.kind === "coding.model_response")?.data).toMatchObject({
          requestId: request.requestId, status: "failed", code: "EFFECT_UNKNOWN",
        });
      }
      expect(provider).toHaveBeenCalledOnce();
      const status = scenario === "settled" ? "SETTLED" : "UNKNOWN";
      const ledger = await host.client.effects.list(actorId, status);
      expect(ledger.effects).toEqual([expect.objectContaining({
        idempotency_key: request.idempotencyKey, attempt_count: 1, side_effect: true, status,
      })]);
    } finally {
      await session.close();
    }
  } finally {
    finishRequest();
    await host.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
}, 25_000);
