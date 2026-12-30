import { createInterface } from "node:readline";
import { Duplex, PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { startPrivateModelProviderWorker } from "../../integration/kernel/provider.js";

const endpoint = "http://127.0.0.1:4199/v1";
const profile = { id: "local", protocol: "openai", upstreamModel: "m", baseUrl: endpoint, apiKey: "fixture-token" };
const snapshot = { protocol_version: 2, resource: "/models/local", required_model_endpoint: endpoint, profile };
const invocation = { actor_id: "actor", resource: "/models/local", action: "complete", stream: true,
  required_model_endpoint: endpoint, args: { prompt: "hi" } };
function wireHarness(fetchImpl?: typeof fetch) {
  const input = new PassThrough();
  const output = new PassThrough();
  const transport = Duplex.from({ readable: input, writable: output });
  const lines = createInterface({ input: output });
  const replies = lines[Symbol.asyncIterator]();
  const finished = startPrivateModelProviderWorker(transport, { fetchImpl });
  return {
    input, transport, finished,
    send(id: string, op: string, payload: object = {}, epoch: number | null = null) {
      input.write(`${JSON.stringify({ frame: "call", id, epoch, op, payload })}\n`);
    },
    async reply() {
      const line = await replies.next();
      if (line.done) throw new Error("private stream ended before receipt");
      return JSON.parse(line.value) as any;
    },
    async configure() {
      this.send("bootstrap", "provider.bridge.configure", snapshot);
      expect(await this.reply()).toMatchObject({ frame: "reply", id: "bootstrap", ok: true,
        result: { protocol_version: 2, resource: "/models/local" } });
    },
    close() { lines.close(); transport.destroy(); },
  };
}
const sse = () => new Response([
  { choices: [{ index: 0, delta: { content: "hello " }, finish_reason: null }] },
  { choices: [{ index: 0, delta: { content: "world" }, finish_reason: null }] },
  { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 17, completion_tokens: 5 } },
].map(x => `data: ${JSON.stringify(x)}\n\n`).join("") + "data: [DONE]\n\n", {
  headers: { "content-type": "text/event-stream" },
});

describe("private versioned model worker transport", () => {
  it("streams actual adapter deltas, preserves exact route and returns one correlated usage receipt", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => sse());
    const h = wireHarness(fetchImpl);
    try {
      await h.configure();
      h.send("health", "provider.bridge.health");
      expect(await h.reply()).toMatchObject({ frame: "reply", id: "health", ok: true, result: { protocol_version: 2 } });
      h.send("c1", "provider.invoke", invocation, 7);
      for (const [sequence, text] of ["hello ", "world"].entries()) {
        expect(await h.reply()).toMatchObject({ protocol_version: 2, call_id: "c1", actor_id: "actor",
          actor_epoch: 7, sequence, kind: "delta", data: { type: "text_delta", text } });
      }
      expect(await h.reply()).toMatchObject({ protocol_version: 2, call_id: "c1", actor_id: "actor",
        actor_epoch: 7, sequence: 2, kind: "final", receipt: { frame: "reply", id: "c1", ok: true,
          result: { usage: { input_tokens: 17, output_tokens: 5 } } } });
      const [url, init] = fetchImpl.mock.calls[0]!;
      expect(String(url)).toBe(endpoint + "/chat/completions");
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-token");
      for (const bad of [{ ...invocation, required_model_endpoint: "http://127.0.0.1:4200/v1" },
        { ...invocation, resource: "/models/other" }]) {
        h.send("bad", "provider.invoke", bad, 7);
        expect(await h.reply()).toMatchObject({ kind: "final", sequence: 0, receipt: { ok: false, error: { code: "CAPABILITY_DENIED" } } });
      }
      expect(fetchImpl).toHaveBeenCalledOnce();
    } finally { h.close(); }
  });

  it("correlates cancellation and suppresses late deltas", async () => {
    let started!: () => void;
    let aborted!: () => void;
    const observedStart = new Promise<void>(resolve => { started = resolve; });
    const observedAbort = new Promise<void>(resolve => { aborted = resolve; });
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      started();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => { aborted(); reject(new Error("cancelled")); }, { once: true });
      });
    });
    const h = wireHarness(fetchImpl);
    try {
      await h.configure();
      h.send("cancelled", "provider.invoke", invocation, 9);
      await observedStart;
      h.send("stop", "provider.cancel", { target_call_id: "cancelled", actor_id: "actor" }, 9);
      await observedAbort;
      expect(await h.reply()).toMatchObject({ kind: "final", call_id: "cancelled", actor_epoch: 9,
        receipt: { ok: false, error: { code: "CANCELLED" } } });
      expect(fetchImpl).toHaveBeenCalledOnce();
    } finally { h.close(); }
  });

  it("closes for malformed/oversized frames, duplicate config or account-backed snapshot", async () => {
    for (const input of ["malformed\n", "x".repeat(4 * 1024 * 1024 + 1)]) {
      const fetchImpl = vi.fn<typeof fetch>();
      const h = wireHarness(fetchImpl);
      h.input.write(input);
      await h.finished;
      expect(fetchImpl).not.toHaveBeenCalled();
      h.close();
    }
    const h = wireHarness();
    h.send("bad", "provider.bridge.configure", { ...snapshot, profile: { ...profile, accountId: "forbidden" } });
    await h.finished;
    h.close();
    const remote = wireHarness();
    remote.send("bad-http", "provider.bridge.configure", { ...snapshot,
      required_model_endpoint: "http://example.test/v1",
      profile: { ...profile, baseUrl: "http://example.test/v1" } });
    await remote.finished;
    remote.close();
    const second = wireHarness();
    await second.configure();
    second.send("again", "provider.bridge.configure", snapshot);
    await second.finished;
    second.close();
  });
});
