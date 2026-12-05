import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import type { ModelAdapterOptions } from "./adapters/types.js";
import { openAiResponsesAdapter } from "./adapters/openai-responses.js";
import { createPromptCacheDiagnostics } from "./prompt-cache-diagnostics.js";
import type { ModelCompleteRequest } from "./schema.js";

it("compares the final wire prefix without writing content, credentials, or routing values", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "duya-cache-test-"));
  const log = path.join(dir, "trace.jsonl");
  let enabled = false;
  let cached: number | undefined;
  const profile = {
    id: "fixture", providerId: "openai-codex", protocol: "openai" as const, upstreamModel: "gpt-6-luna",
    baseUrl: "https://chatgpt.com/backend-api", apiKey: "secret-api-key",
  };
  const req: ModelCompleteRequest = {
    system: [{ text: "private-system" }],
    messages: [{ role: "user", content: [{ type: "text", text: "private-first-msg" }] }],
    providerOptions: { promptCacheKey: "private-cache-key" },
  };
  const options = {
    sessionAffinityKey: "private-affinity",
    promptCacheDiagnostics: createPromptCacheDiagnostics(log, () => enabled),
    headers: { "session-id": "private-routing-id" },
    fetchImpl: async () => Response.json({
      id: "private-response-id", output: [], status: "completed",
      usage: { input_tokens: 3000, ...(cached === undefined ? {} : { input_tokens_details: { cached_tokens: cached } }) },
    }),
  };
  const call = (input: ModelCompleteRequest, transformBody?: ModelAdapterOptions["transformBody"]) =>
    openAiResponsesAdapter.complete(profile, input, { ...options, transformBody });
  try {
    await call(req);
    expect(() => statSync(log)).toThrow();
    enabled = true;
    await call(req);
    cached = 0;
    const appended: ModelCompleteRequest = {
      ...req, messages: [...req.messages, { role: "assistant", content: [{ type: "text", text: "private-answer" }] }],
    };
    await call(appended);
    cached = 2048;
    await call(appended, body => ({ ...body, instructions: "private-transform", tools: [{ name: "private-tool" }] }));
    await openAiResponsesAdapter.complete({ ...profile, baseUrl: "https://example.com/backend-api" }, req, options);
    const raw = readFileSync(log, "utf8");
    const rows = raw.trim().split("\n").map(line => JSON.parse(line));
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ comparison: null, inputTokens: 3000, cachedTokens: null });
    expect(rows[1]).toMatchObject({ comparison: { priorInputItems: 2, commonInputItems: 2, changedSections: [] }, cachedTokens: 0 });
    expect(rows[2]).toMatchObject({ comparison: { priorInputItems: 3, commonInputItems: 3, changedSections: ["system", "tools"] }, cachedTokens: 2048 });
    expect(rows.every(row => row.session === rows[0].session)).toBe(true);
    expect(raw).not.toMatch(/private-|secret-api-key|gpt-6-luna|chatgpt/);
    expect(statSync(log).mode & 0o777).toBe(0o600);
    await openAiResponsesAdapter.complete(profile, { ...req, messages: [
      { role: "user", content: [{ type: "text", text: "private-rewritten-msg" }] },
    ] }, {
      ...options,
      fetchImpl: async () => new Response('data: ' + JSON.stringify({
        type: "response.completed", response: { status: "completed", usage: { input_tokens: 3000, input_tokens_details: { cached_tokens: 1024 } } },
      }) + "\n\n", { headers: { "content-type": "text/event-stream" } }),
    });
    const streamed = JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1)!);
    expect(streamed).toMatchObject({ comparison: { commonInputItems: 1 }, cachedTokens: 1024 });
    expect(JSON.stringify(streamed)).not.toContain("private-rewritten-msg");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
