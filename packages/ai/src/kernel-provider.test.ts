import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startModelProviderServer } from "./kernel-provider.js";
import { ModelRuntime } from "./runtime.js";
import type { AuthAccount } from "./auth/types.js";
import type { WireFrame } from "@duya/protocol";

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
