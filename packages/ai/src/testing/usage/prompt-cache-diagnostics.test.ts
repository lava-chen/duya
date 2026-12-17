import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import type { ModelAdapterOptions } from "../../providers/shared/adapter.js";
import { anthropicAdapter } from "../../providers/anthropic/messages.js";
import { openAiAdapter } from "../../providers/openai/chat-completions.js";
import { openAiResponsesAdapter } from "../../providers/openai/responses.js";
import { createPromptCacheDiagnostics } from "../../usage/prompt-cache-diagnostics.js";
import type { ModelCompleteRequest } from "../../core/schema.js";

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
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({ comparison: null, inputTokens: 3000, cachedTokens: null, cacheWriteTokens: null });
    expect(rows[1]).toMatchObject({ comparison: { priorInputItems: 2, commonInputItems: 2, changedSections: [] }, cachedTokens: 0 });
    expect(rows[2]).toMatchObject({ comparison: { priorInputItems: 3, commonInputItems: 3, changedSections: ["system", "tools"] }, cachedTokens: 2048 });
    // A different endpoint starts a fresh chain instead of diffing against the
    // other endpoint's prefix.
    expect(rows[3]).toMatchObject({ comparison: null, inputTokens: 3000, cachedTokens: 2048 });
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

it("compares messages-shaped Anthropic requests with the system prefix first", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "duya-cache-test-"));
  const log = path.join(dir, "trace.jsonl");
  const diagnostics = createPromptCacheDiagnostics(log);
  const profile = {
    id: "claude", protocol: "anthropic" as const, upstreamModel: "claude-sonnet-4-20250514", apiKey: "test-only",
  };
  const fetchImpl: typeof fetch = async () => Response.json({
    content: [{ type: "text", text: "ok" }], stop_reason: "end_turn",
    usage: { input_tokens: 100, output_tokens: 5 },
  });
  const rows = () => readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const call = (req: ModelCompleteRequest) =>
    anthropicAdapter.complete(profile, req, { fetchImpl, sessionAffinityKey: "session-a", promptCacheDiagnostics: diagnostics });
  try {
    await call({ system: [{ text: "system-one" }], messages: [{ role: "user", content: [{ type: "text", text: "first" }] }] });
    await call({ system: [{ text: "system-one" }], messages: [
      { role: "user", content: [{ type: "text", text: "first" }] },
      { role: "assistant", content: [{ type: "text", text: "answer" }] },
    ] });
    await call({ system: [{ text: "system-two" }], messages: [
      { role: "user", content: [{ type: "text", text: "first" }] },
      { role: "assistant", content: [{ type: "text", text: "answer" }] },
    ] });
    const logged = rows();
    expect(logged).toHaveLength(3);
    expect(logged[0]).toMatchObject({ comparison: null, inputItems: 2, inputTokens: 100, cachedTokens: null, cacheWriteTokens: null });
    expect(logged[1]).toMatchObject({ comparison: { priorInputItems: 2, commonInputItems: 2, changedSections: [] } });
    // A system change breaks the prefix at item 0 and flags the system section.
    expect(logged[2]).toMatchObject({ comparison: { priorInputItems: 3, commonInputItems: 0, changedSections: ["system"] } });
    expect(JSON.stringify(logged)).not.toContain("system-one");
    expect(JSON.stringify(logged)).not.toContain("system-two");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("compares chat-completions requests across providers and records cache writes", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "duya-cache-test-"));
  const log = path.join(dir, "trace.jsonl");
  const diagnostics = createPromptCacheDiagnostics(log);
  const fetchImpl: typeof fetch = async () => Response.json({
    choices: [{ finish_reason: "stop", message: { content: "ok" } }],
    usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 10 } },
  });
  const rows = () => readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const deepseek = {
    id: "deepseek", providerId: "deepseek", protocol: "openai" as const,
    upstreamModel: "deepseek-chat", baseUrl: "https://api.deepseek.com", apiKey: "test-only",
  };
  const openai = {
    ...deepseek, id: "openai", providerId: "openai", upstreamModel: "gpt-6-luna", baseUrl: "https://api.openai.com",
  };
  const req: ModelCompleteRequest = {
    system: [{ text: "chat-system" }],
    messages: [{ role: "user", content: [{ type: "text", text: "first" }] }],
  };
  const call = (profile: typeof deepseek, input: ModelCompleteRequest) =>
    openAiAdapter.complete(profile, input, { fetchImpl, sessionAffinityKey: "session-b", promptCacheDiagnostics: diagnostics });
  try {
    await call(deepseek, req);
    await call(deepseek, { ...req, messages: [...req.messages, { role: "assistant", content: [{ type: "text", text: "answer" }] }] });
    // Same session, different provider endpoint: a fresh chain, not a diff.
    await call(openai, req);
    const logged = rows();
    expect(logged).toHaveLength(3);
    expect(logged[0]).toMatchObject({ comparison: null, inputItems: 2, inputTokens: 100, cachedTokens: 40, cacheWriteTokens: 10 });
    expect(logged[1]).toMatchObject({ comparison: { priorInputItems: 2, commonInputItems: 2, changedSections: [] } });
    expect(logged[2]).toMatchObject({ comparison: null, inputItems: 2 });
    expect(JSON.stringify(logged)).not.toContain("chat-system");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
