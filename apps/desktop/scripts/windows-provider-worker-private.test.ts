import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";
import { buildStandaloneProviderWorker } from "./build-windows-provider-worker.mjs";

it("the actual bundled Node worker consumes a private snapshot and streams to a controlled provider, not its legacy socket", async () => {
  const dir = await mkdtemp(join(tmpdir(), "duya-private-bundle-"));
  const requests: Array<{ auth: string | undefined; path: string | undefined; model: unknown }> = [];
  const server = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk.toString();
    requests.push({ auth: req.headers.authorization, path: req.url, model: JSON.parse(body).model });
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const chunk of [
      { choices: [{ index: 0, delta: { content: "first" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: "second" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } },
    ]) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture endpoint missing");
  const endpoint = `http://127.0.0.1:${address.port}/v1`;
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const worker = join(dir, "provider-worker.cjs");
    await buildStandaloneProviderWorker(worker);
    child = spawn(process.execPath, [worker, "--kernel-private-stdio"], {
      stdio: ["pipe", "pipe", "pipe"],
      // Intentionally invalid ordinary configuration: private mode must not read it.
      env: { ...process.env, DUYA_PROVIDER_CONFIG_JSON: "{not-json" },
    });
    const exited = once(child, "exit");
    let stderr = ""; child.stderr!.on("data", chunk => { stderr = (stderr + chunk).slice(-2000); });
    const lines = createInterface({ input: child.stdout! });
    const iter = lines[Symbol.asyncIterator]();
    const send = (id: string, op: string, payload: object, epoch: number | null = null) =>
      child!.stdin!.write(`${JSON.stringify({ frame: "call", id, op, epoch, payload })}\n`);
    const get = async () => {
      const frame = await iter.next();
      if (frame.done) throw new Error("bundled worker exited before reply: " + stderr);
      return JSON.parse(frame.value);
    };
    send("cfg", "provider.bridge.configure", { protocol_version: 2, resource: "/models/exact",
      required_model_endpoint: endpoint, profile: { id: "exact", protocol: "openai",
        upstreamModel: "controlled-fixture", baseUrl: endpoint, apiKey: "fixture-key" } });
    expect(await get()).toMatchObject({ frame: "reply", id: "cfg", ok: true, result: { protocol_version: 2 } });
    send("real-adapter", "provider.invoke", { actor_id: "actor", resource: "/models/exact", action: "complete",
      stream: true, required_model_endpoint: endpoint, args: { prompt: "test" } }, 5);
    for (const [sequence,text] of ["first", "second"].entries()) {
      expect(await get()).toMatchObject({ kind: "delta", sequence, call_id: "real-adapter", actor_epoch: 5,
        data: { type: "text_delta", text } });
    }
    expect(await get()).toMatchObject({ kind: "final", sequence: 2, receipt: { ok: true,
      result: { usage: { input_tokens: 3, output_tokens: 2 } } } });
    expect(requests).toEqual([{ auth: "Bearer fixture-key", path: "/v1/chat/completions", model: "controlled-fixture" }]);
    child.stdin!.end();
    expect((await exited)[0]).toBe(0);
    lines.close();
  } finally {
    if (child?.exitCode === null) child.kill();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
