import { createInterface } from "node:readline";
import { Duplex, PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { createModelProviderStreamHandler } from "../../integration/kernel/provider.js";

function wireHarness(fetchImpl?: typeof fetch) {
  const input = new PassThrough();
  const output = new PassThrough();
  const transport = Duplex.from({ readable: input, writable: output });
  const lines = createInterface({ input: output });
  const replies = lines[Symbol.asyncIterator]();
  createModelProviderStreamHandler({
    profiles: [{ id: "local", protocol: "openai", upstreamModel: "m", baseUrl: "http://127.0.0.1:4199/v1" }],
    fetchImpl,
  }, "private-stdio")(transport);
  return {
    input,
    transport,
    async send(id: string, op: string, payload: object = {}) {
      input.write(`${JSON.stringify({ frame: "call", id, epoch: null, op, payload })}\n`);
      const line = await replies.next();
      if (line.done) throw new Error("private stream ended before receipt");
      return JSON.parse(line.value) as unknown;
    },
    close() { lines.close(); transport.destroy(); },
  };
}

describe("private model worker transport", () => {
  const payload = {
    actor_id: "actor", resource: "/models/local", action: "complete", stream: false,
    required_model_endpoint: "http://127.0.0.1:4199/v1", args: { prompt: "hi" },
  };
  it("uses genuine model completion, preserves route binding, and returns correlated usage", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      choices: [{ message: { content: "hello" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 17, completion_tokens: 5 },
    }));
    const h = wireHarness(fetchImpl);
    try {
      expect(await h.send("health", "provider.bridge.health")).toMatchObject({
        frame: "reply", id: "health", ok: true, result: { protocol_version: 1 },
      });
      expect(await h.send("complete", "provider.invoke", payload)).toMatchObject({
        frame: "reply", id: "complete", ok: true, result: { usage: { input_tokens: 17, output_tokens: 5 } },
      });
      expect(fetchImpl).toHaveBeenCalledOnce();
      const [url, init] = fetchImpl.mock.calls[0]!;
      expect(String(url)).toBe("http://127.0.0.1:4199/v1/chat/completions");
      expect(init?.redirect).toBe("error");
      expect(await h.send("wrong", "provider.invoke", { ...payload, required_model_endpoint: "http://127.0.0.1:4200/v1" }))
        .toMatchObject({ frame: "reply", id: "wrong", ok: false, error: { code: "DRIVER_ERROR" } });
      expect(await h.send("stream", "provider.invoke", { ...payload, stream: true }))
        .toMatchObject({ frame: "reply", id: "stream", ok: false, error: { code: "INVALID_ARGUMENT" } });
      expect(await h.send("bare", "provider.invoke", { ...payload, resource: "local" }))
        .toMatchObject({ frame: "reply", id: "bare", ok: false, error: { code: "INVALID_ARGUMENT" } });
      expect(fetchImpl).toHaveBeenCalledOnce();
    } finally { h.close(); }
  });

  it("aborts the real provider request when the private owner closes", async () => {
    let started!: () => void;
    let aborted!: () => void;
    const observedStart = new Promise<void>((resolve) => { started = resolve; });
    const observedAbort = new Promise<void>((resolve) => { aborted = resolve; });
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      started();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted();
          reject(new Error("private transport closed"));
        }, { once: true });
      });
    });
    const h = wireHarness(fetchImpl);
    const pending = h.send("cancel", "provider.invoke", payload).catch(() => undefined);
    await observedStart;
    h.close();
    await observedAbort;
    await pending;
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("closes when the owned stream carries oversized or malformed input", async () => {
    for (const input of ["malformed\n", "x".repeat(4 * 1024 * 1024 + 1)]) {
      const fetchImpl = vi.fn<typeof fetch>();
      const h = wireHarness(fetchImpl);
      const closed = new Promise<void>((resolve) => h.transport.once("close", resolve));
      h.input.write(input);
      await closed;
      expect(fetchImpl).not.toHaveBeenCalled();
      h.close();
    }
  });
});
