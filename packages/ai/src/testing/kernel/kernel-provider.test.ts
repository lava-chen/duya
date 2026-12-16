import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createPromptCacheDiagnostics, startModelProviderServer } from "../../integration/kernel/provider.js";
import { ModelRuntime } from "../../runtime/model-runtime.js";
import type { AuthAccount } from "../../auth/types.js";
import type { ModelCompleteRequest } from "../../core/schema.js";
import type { WireFrame } from "@duya-ai/protocol";

function sendNdjsonAndCollect(
  socketPath: string,
  callFrames: WireFrame[],
  stopAfterReplies: number,
): Promise<WireFrame[]> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath, () => {
      for (const f of callFrames) {
        sock.write(`${JSON.stringify(f)}\n`);
      }
    });
    sock.setEncoding("utf8");
    const frames: WireFrame[] = [];
    let buf = "";
    let replyCount = 0;

    sock.on("error", reject);
    sock.on("data", (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const parsed = JSON.parse(line) as WireFrame;
        frames.push(parsed);
        if (parsed.frame === "reply") {
          replyCount++;
          if (replyCount >= stopAfterReplies) {
            sock.end();
            resolve(frames);
            return;
          }
        }
      }
    });
  });
}

describe("startModelProviderServer", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("routes Codex requests with an opaque session key and does not conflate missing cache data with zero", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-ai-affinity-"));
    tempDirs.push(dir);
    const account: AuthAccount = {
      meta: { accountId: "a", providerId: "openai-codex", label: "Fixture", authType: "oauth", status: "ready" },
      credential: { type: "oauth", accessToken: "fixture-token", refreshToken: "unused", expiresAt: Date.now() + 3_600_000 },
    };
    const runtime = new ModelRuntime({
      async read() { return account; },
      async modify() { return account; },
      async delete() {},
    });
    const captured: { url: string; body: Record<string, unknown>; headers: Headers }[] = [];
    const diagnosticsFile = path.join(dir, "diagnostics.jsonl");
    const server = await startModelProviderServer({
      promptCacheDiagnostics: createPromptCacheDiagnostics(diagnosticsFile),
      socketPath: path.join(dir, "model.sock"),
      runtime,
      profiles: [
        { id: "codex", providerId: "openai-codex", modelId: "gpt-5", accountId: "a", providerOptions: { store: false } },
        { id: "mirror", providerId: "openai-codex", modelId: "gpt-5", accountId: "a", baseUrlOverride: "https://example.test/backend-api" },
        { id: "chat", protocol: "openai", upstreamModel: "gpt-4o" },
      ],
      fetchImpl: async (url, init) => {
        captured.push({ url: String(url), body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers) });
        if (String(url).endsWith("chat/completions")) {
          return Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
        }
        return Response.json({ status: "completed", output: [], usage: {
          input_tokens: 1500, output_tokens: 5,
          ...(captured.length === 1 ? {} : { input_tokens_details: { cached_tokens: captured.length === 2 ? 0 : 1000 } }),
        } });
      },
    });
    const messages: ModelCompleteRequest["messages"] = [{ role: "user", content: [{ type: "text", text: "start here" }] }];
    const invoke = async (id: string, actorId: string | undefined, profile: string, args: Partial<ModelCompleteRequest> = {}) => {
      const [reply] = await sendNdjsonAndCollect(server.socketPath, [{
        frame: "call", id, epoch: null, op: "provider.invoke", payload: {
          ...(actorId ? { actor_id: actorId } : {}),
          resource: `/models/${profile}`, action: "complete", args: {
            system: "stable instructions", messages, ...args,
          } as never,
        },
      }], 1);
      expect(reply).toMatchObject({ frame: "reply", ok: true });
      return (reply as { result: { output: { usage: unknown } } }).result.output.usage;
    };
    try {
      const initial = await invoke("call_1", "first-private-actor", "codex");
      const resumed = await invoke("call_2", "first-private-actor", "codex", { messages: [
        ...messages, { role: "assistant", content: [
          { type: "tool_use", id: "call_a", name: "read", input: { path: "a.txt" } },
          { type: "tool_use", id: "call_b", name: "read", input: { path: "b.txt" } },
        ] },
        { role: "user", content: [
          { type: "tool_result", toolUseId: "call_a", ok: true, content: "a" },
          { type: "tool_result", toolUseId: "call_b", ok: true, content: "b" },
        ] },
        { role: "user", content: [{ type: "text", text: "runtime notice" }] },
      ] });
      const fork = await invoke("call_3", "fork-private-actor", "codex");
      await invoke("call_4", "first-private-actor", "codex", { providerOptions: { promptCacheKey: "explicit-affinity", store: true } });
      await invoke("call_5", "first-private-actor", "mirror", { providerOptions: { promptCacheKey: "explicit-affinity" } });
      await invoke("call_6", "first-private-actor", "chat");
      await invoke("call_7", undefined, "codex");
      const [first, second, third, explicit, mirror, chat, noSession] = captured;
      expect(first!.url).toBe("https://chatgpt.com/backend-api/codex/responses");
      const key = first!.body.prompt_cache_key;
      expect(key).toMatch(/^[a-f0-9]{64}$/);
      expect(JSON.stringify(first)).not.toContain("first-private-actor");
      expect(first!.headers.get("session-id")).toBe(key);
      expect(second!.headers.get("session-id")).toBe(key);
      expect(second!.body.prompt_cache_key).toBe(key);
      expect((second!.body.input as unknown[]).slice(0, 2)).toEqual(first!.body.input);
      expect((second!.body.input as unknown[]).slice(-3)).toEqual([
        { type: "function_call_output", call_id: "call_a", output: "a" },
        { type: "function_call_output", call_id: "call_b", output: "b" },
        { role: "user", content: [{ type: "input_text", text: "runtime notice" }] },
      ]);
      expect(third!.body.prompt_cache_key).not.toBe(key);
      expect(third!.headers.get("session-id")).toBe(third!.body.prompt_cache_key);
      expect(explicit!.body).toMatchObject({ prompt_cache_key: "explicit-affinity", store: true });
      expect(explicit!.headers.get("session-id")).toBe("explicit-affinity");
      for (const request of [mirror!, chat!, noSession!]) {
        expect(request.body).not.toHaveProperty("prompt_cache_key");
        expect(request.headers.has("session-id")).toBe(false);
      }
      expect(initial).not.toHaveProperty("cacheReadTokens");
      expect(resumed).toMatchObject({ inputTokens: 1500, cacheReadTokens: 0 });
      expect(fork).toMatchObject({ inputTokens: 500, cacheReadTokens: 1000 });
      const lines = fs.readFileSync(diagnosticsFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
      expect(lines).toHaveLength(6);
      expect(lines[0]).toMatchObject({ comparison: null, cachedTokens: null });
      expect(lines[1]).toMatchObject({ comparison: { priorInputItems: 2, commonInputItems: 2, changedSections: [] }, cachedTokens: 0 });
      expect(lines[2]).toMatchObject({ comparison: null, cachedTokens: 1000 });
      expect(lines[2].session).not.toBe(lines[0].session);
      expect(lines[3].comparison.changedSections).toContain("routing");
      // Diagnostics are not Codex-only: the non-Codex endpoint (mirror) and the
      // chat-completions profile are each diagnosed on their own chain.
      expect(lines[4]).toMatchObject({ comparison: null, cachedTokens: 1000 });
      expect(lines[5]).toMatchObject({ comparison: null, inputTokens: null, cachedTokens: null });
    } finally { await server.close(); }
  });

  it("pins Kernel-managed model invocations to the configured base path without redirecting", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-ai-managed-"));
    tempDirs.push(dir);
    const socketPath = path.join(dir, "model.sock");
    const account: AuthAccount = {
      meta: { accountId: "local", providerId: "openai-compatible", label: "Fixture", authType: "api_key",
        status: "ready", endpointOrigin: "http://localhost:19399" },
      credential: { type: "api_key", key: "fixture-only" },
    };
    const runtime = new ModelRuntime({
      async read() { return account; },
      async modify() { return account; },
      async delete() {},
    });
    let accountBase = "http://localhost:19399/runner/v1";
    const calls: Array<{ url: string; redirect?: RequestRedirect }> = [];
    const server = await startModelProviderServer({
      socketPath, runtime,
      profiles: [
        { id: "legacy", protocol: "openai", upstreamModel: "llm", baseUrl: "http://localhost:19399/runner/v1" },
        { id: "implicit", protocol: "openai", upstreamModel: "llm" },
      ],
      resolveProfile: id => id === "local"
        ? { id, providerId: "openai-compatible", accountId: "local", modelId: "llm", baseUrlOverride: accountBase }
        : undefined,
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), redirect: init?.redirect });
        return Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
      },
    });
    const invoke = async (id: string, profile: string, required?: string | null) => {
      const [reply] = await sendNdjsonAndCollect(socketPath, [{
        frame: "call", id, epoch: null, op: "provider.invoke",
        payload: {
          resource: `/models/${profile}`, action: "complete",
          ...(required !== undefined ? { required_model_endpoint: required } : {}),
          args: { prompt: "private fixture prompt", required_model_endpoint: "http://localhost:19399/untrusted" },
        },
      }], 1);
      return reply;
    };
    const expected = "http://LOCALHOST:19399/runner/v1/";
    try {
      expect(await invoke("managed", "local", expected)).toMatchObject({ ok: true });
      expect(await invoke("legacy-managed", "legacy", expected)).toMatchObject({ ok: true });
      expect(calls).toEqual(Array.from({ length: 2 }, () => ({
        url: "http://localhost:19399/runner/v1/chat/completions", redirect: "error",
      })));
      accountBase = "http://localhost:19399/runner/v1-other";
      const mismatch = await invoke("changed", "local", expected);
      expect(mismatch).toMatchObject({ ok: false, error: { details: { aiCode: "invalid_request" } } });
      expect(JSON.stringify(mismatch)).not.toMatch(/fixture-only|private fixture prompt|19399/);
      expect(await invoke("implicit", "implicit", expected)).toMatchObject({ ok: false });
      for (const malformed of [
        null, "http://user:secret@localhost:19399/runner/v1", "http://@localhost:19399/runner/v1",
        "http://localhost:19399/runner/v1?", "http://localhost:19399/runner/v1#",
      ]) {
        expect(await invoke("malformed", "legacy", malformed)).toMatchObject({ ok: false });
      }
      expect(calls).toHaveLength(2);

      // Request arguments cannot impose a route; unmanaged legacy calls keep existing behavior.
      expect(await invoke("unmanaged", "legacy")).toMatchObject({ ok: true });
      expect(calls.at(-1)?.redirect).toBeUndefined();
    } finally { await server.close(); }
  });

  it("rejects malformed model messages without closing the provider", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-ai-invalid-"));
    tempDirs.push(dir);
    const socketPath = path.join(dir, "model.sock");
    let calls = 0;
    const server = await startModelProviderServer({
      socketPath,
      profiles: [{ id: "default", protocol: "openai", upstreamModel: "gpt-4o" }],
      fetchImpl: async () => { calls++; return Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }); },
    });
    const frame = (id: string, args: unknown): WireFrame => ({ frame: "call", id, epoch: null, op: "provider.invoke", payload: { resource: "/models/default", action: "complete", args: args as never } });
    try {
      const replies = await sendNdjsonAndCollect(socketPath, [
        frame("bad", { messages: [{ role: "user", content: [{ type: "image" }] }] }),
        frame("good", { messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }] }),
      ], 2);
      expect(replies.find((reply) => reply.frame === "reply" && reply.id === "bad")).toMatchObject({ ok: false, error: { details: { aiCode: "invalid_request" } } });
      expect(replies.find((reply) => reply.frame === "reply" && reply.id === "good")).toMatchObject({ ok: true });
      expect(calls).toBe(1);
    } finally { await server.close(); }
  });

  it("accounts for cached input in the Kernel usage total", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-ai-usage-"));
    tempDirs.push(dir);
    const socketPath = path.join(dir, "model.sock");
    const server = await startModelProviderServer({
      socketPath,
      profiles: [{ id: "default", protocol: "openai", upstreamModel: "gpt-4o" }],
      fetchImpl: async () => Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 40 } } }),
    });
    try {
      const frames = await sendNdjsonAndCollect(socketPath, [{ frame: "call", id: "usage", epoch: null, op: "provider.invoke", payload: { resource: "/models/default", action: "complete", args: { prompt: "hello" } } }], 1);
      expect(frames[0]).toMatchObject({ ok: true, result: { usage: { input_tokens: 100 }, output: { usage: { inputTokens: 60, cacheReadTokens: 40 } } } });
    } finally { await server.close(); }
  });

  it("preserves tool and provider options in prompt shorthand", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-ai-options-"));
    tempDirs.push(dir);
    const socketPath = path.join(dir, "model.sock");
    let captured: Record<string, unknown> = {};
    const server = await startModelProviderServer({ socketPath, profiles: [{ id: "default", protocol: "openai", upstreamModel: "deepseek-flash", baseUrl: "https://api.deepseek.com" }], fetchImpl: async (_url, init) => {
      captured = JSON.parse(String(init?.body));
      return Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
    } });
    try {
      const frames = await sendNdjsonAndCollect(socketPath, [{ frame: "call", id: "opts", epoch: null, op: "provider.invoke", payload: { resource: "/models/default", action: "complete", args: { prompt: "hi", tools: [{ name: "read", description: "read", inputSchema: { type: "object" } }], providerOptions: { thinking: { type: "enabled" } } } } }], 1);
      expect(frames[0]).toMatchObject({ ok: true });
      expect(captured).toMatchObject({ thinking: { type: "enabled" }, tools: [{ function: { name: "read" } }] });
    } finally { await server.close(); }
  });

  it("streams push/delta frames and returns UsageTotals.cost_micros_usd over UDS", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-ai-prov-"));
    tempDirs.push(dir);
    const socketPath = path.join(dir, "model.sock");

    const encoder = new TextEncoder();
    const fetchImpl: typeof fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ choices: [{ delta: { content: "Hi " } }] })}\n\n`,
              ),
            );
            c.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ choices: [{ finish_reason: "stop", delta: { content: "there" } }], usage: { prompt_tokens: 1000, completion_tokens: 200 } })}\n\n`,
              ),
            );
            c.enqueue(encoder.encode("data: [DONE]\n\n"));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );

    const server = await startModelProviderServer({
      socketPath,
      fetchImpl,
      profiles: [
        {
          id: "default",
          protocol: "openai",
          upstreamModel: "gpt-4o",
          apiKey: "k",
        },
      ],
    });

    try {
      expect(server.descriptors()[0]?.resource).toBe("/models/default");
      const frames = await sendNdjsonAndCollect(
        socketPath,
        [
          {
            frame: "call",
            id: "call_1",
            epoch: null,
            op: "provider.invoke",
            payload: {
              resource: "/models/default",
              action: "complete",
              args: { messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] },
              stream: true,
            },
          },
        ],
        1,
      );

      const deltas = frames.filter((f) => f.frame === "push" && f.kind === "delta");
      expect(deltas).toHaveLength(2);
      const reply = frames.find((f) => f.frame === "reply");
      expect(reply).toBeDefined();
      if (reply && reply.frame === "reply") {
        expect(reply.ok).toBe(true);
        const result = reply.result as {
          output: { content: Array<{ type: string; text: string }> };
          usage: { input_tokens: number; output_tokens: number; cost_micros_usd: number };
        };
        expect(result.output.content).toEqual([{ type: "text", text: "Hi there" }]);
        expect(result.usage.input_tokens).toBe(1000);
        expect(result.usage.output_tokens).toBe(200);
        expect(result.usage.cost_micros_usd).toBe(4500);
      }
    } finally {
      await server.close();
    }
  });

  it("aborts in-flight HTTP request when receiving provider.cancel", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-ai-cancel-"));
    tempDirs.push(dir);
    const socketPath = path.join(dir, "model.sock");

    let aborted = false;
    const fetchImpl: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });

    const server = await startModelProviderServer({
      socketPath,
      fetchImpl,
      profiles: [{ id: "default", protocol: "openai", upstreamModel: "gpt-4o" }],
    });

    try {
      const frames = await new Promise<WireFrame[]>((resolve, reject) => {
        const sock = net.createConnection(socketPath, () => {
          sock.write(
            `${JSON.stringify({
              frame: "call",
              id: "c_abort",
              epoch: null,
              op: "provider.invoke",
              payload: {
                resource: "/models/default",
                action: "complete",
                args: { prompt: "slow" },
                stream: true,
              },
            })}\n`,
          );
          setTimeout(() => {
            sock.write(
              `${JSON.stringify({
                frame: "call",
                id: "c_cancel",
                epoch: null,
                op: "provider.cancel",
                payload: { target_call_id: "c_abort" },
              })}\n`,
            );
          }, 20);
        });
        sock.setEncoding("utf8");
        const collected: WireFrame[] = [];
        let buf = "";
        sock.on("error", reject);
        sock.on("data", (chunk: string) => {
          buf += chunk;
          let nl: number;
          while ((nl = buf.indexOf("\n")) !== -1) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (!line.trim()) continue;
            const parsed = JSON.parse(line) as WireFrame;
            collected.push(parsed);
            if (parsed.frame === "reply") {
              sock.end();
              resolve(collected);
              return;
            }
          }
        });
      });

      expect(aborted).toBe(true);
      const reply = frames.find((f) => f.frame === "reply");
      expect(reply?.frame === "reply" && reply.ok).toBe(false);
      expect(reply?.frame === "reply" && reply.error?.code).toBe("CANCELLED");
    } finally {
      await server.close();
    }
  });
  it("resolves Host accounts over UDS without leaking credentials and preserves thinking replay", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-ai-account-"));
    tempDirs.push(dir);
    let account: AuthAccount | undefined = {
      meta: { accountId: "a", providerId: "anthropic", label: "Personal", authType: "api_key", status: "ready" },
      credential: { type: "api_key", key: "secret-key" },
    };
    const runtime = new ModelRuntime({
      async read() { return account; },
      async modify(_id, update) { account = await update(account); return account; },
      async delete() { account = undefined; },
    });
    const server = await startModelProviderServer({
      socketPath: path.join(dir, "model.sock"), runtime,
      profiles: [{ id: "private", providerId: "anthropic", modelId: "claude-test", accountId: "a" }],
      fetchImpl: async (_url, init) => {
        expect(new Headers(init?.headers).get("x-api-key")).toBe("secret-key");
        const body = JSON.parse(String(init?.body));
        expect(body.messages[0].content).toEqual([
          { type: "thinking", thinking: "reason", signature: "signature" },
          { type: "redacted_thinking", data: "opaque-data" },
        ]);
        return Response.json({ content: [{ type: "redacted_thinking", data: "opaque-data" }],
          stop_reason: "end_turn", usage: { input_tokens: 4, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 1 } });
      },
    });
    try {
      const frames = await sendNdjsonAndCollect(server.socketPath, [{ frame: "call", id: "a", epoch: null,
        op: "provider.invoke", payload: { resource: "/models/private", action: "complete", args: {
          messages: [{ role: "assistant", content: [{ type: "thinking", text: "reason", signature: "signature" },
            { type: "thinking", text: "", redactedData: "opaque-data" }] }],
        } } }], 1);
      const reply = frames.find(f => f.frame === "reply");
      expect(reply?.frame === "reply" && reply.result).toMatchObject({ output: {
        content: [{ type: "thinking", text: "", redactedData: "opaque-data" }],
        usage: { cacheReadTokens: 3, cacheWriteTokens: 1 },
      } });
      expect(JSON.stringify([frames, server.descriptors()])).not.toContain("secret-key");
      await runtime.logout("a");
      const errors = await sendNdjsonAndCollect(server.socketPath, [{ frame: "call", id: "b", epoch: null,
        op: "provider.invoke", payload: { resource: "/models/private", action: "complete", args: { prompt: "hello" } } }], 1);
      expect(errors[0]).toMatchObject({ frame: "reply", ok: false, error: { details: { aiCode: "auth_invalid" } } });
    } finally { await server.close(); }
  });

});
