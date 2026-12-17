import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Run in a separate node:test worker. Real model runtimes see only synthetic transports.
test(
  "matrix exchanges all finite choices through the real provider adapters",
  { timeout: 30000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "duya-matrix-fixture-"));
    const before = { ...process.env };
    const original = {
      WebSocket: globalThis.WebSocket,
      fetch: globalThis.fetch,
      log: console.log,
      argv: process.argv,
      exit: process.exitCode,
    };
    t.after(() => {
      globalThis.WebSocket = original.WebSocket;
      globalThis.fetch = original.fetch;
      console.log = original.log;
      process.argv = original.argv;
      process.exitCode = original.exit;
      for (const key of ["DUYA_DATA_ROOT", "DUYA_REALTIME_GEMINI_API_KEY"]) {
        if (before[key] === undefined) delete process.env[key];
        else process.env[key] = before[key];
      }
      rmSync(root, { recursive: true, force: true });
    });
    process.env.DUYA_DATA_ROOT = root;
    process.env.DUYA_REALTIME_GEMINI_API_KEY = "synthetic";
    const jwt =
      "e30." +
      Buffer.from(
        JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } }),
      ).toString("base64url") +
      ".fixture";
    writeFileSync(
      join(root, "accounts.json"),
      JSON.stringify({
        test: {
          meta: {
            accountId: "test",
            providerId: "openai-codex",
            authType: "oauth",
            label: "fixture",
            status: "ready",
          },
          credential: {
            type: "oauth",
            accessToken: jwt,
            refreshToken: "fixture",
            expiresAt: Date.now() + 3600000,
          },
        },
      }),
      { mode: 0o600 },
    );
    const choices = ["LEFT", "RIGHT", "ABSENT", "LEFT", "ABSENT", "RIGHT"];
    let generation = 0,
      video = 0,
      replies = 0,
      report;
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), "https://chatgpt.com/backend-api/codex/responses");
      assert.match(String(init.body), /data:image\/jpeg;base64,/);
      const text = choices[generation++ % choices.length];
      const item = { type: "message", id: "msg", content: [{ type: "output_text", text }] };
      return new Response(
        [
          { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg" } },
          { type: "response.output_text.delta", output_index: 0, delta: text },
          { type: "response.output_item.done", output_index: 0, item },
          {
            type: "response.completed",
            response: { status: "completed", output: [item], usage: { input_tokens: 7, output_tokens: 2 } },
          },
        ]
          .map((chunk) => "data: " + JSON.stringify(chunk) + "\n\n")
          .join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    };
    globalThis.WebSocket = class extends EventTarget {
      readyState = 1;
      bufferedAmount = 0;
      constructor(url) {
        super();
        assert.equal(new URL(url).searchParams.get("key"), "synthetic");
        queueMicrotask(() => this.dispatchEvent(new Event("open")));
      }
      close() {
        this.readyState = 3;
      }
      send(raw) {
        const { setup, realtimeInput, toolResponse } = JSON.parse(raw);
        const push = (data) =>
          this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) }));
        if (setup) push({ setupComplete: {} });
        if (realtimeInput?.video) ++video;
        if (toolResponse) ++replies;
        if (realtimeInput?.text) {
          const revision = Number(realtimeInput.text.match(/revision (\d+)$/)[1]);
          push({
            toolCall: {
              functionCalls: [
                { id: "t" + revision, name: "choose", args: { revision, side: choices[revision - 1] } },
              ],
            },
          });
        }
      }
    };
    process.argv = ["node", "matrix.mjs", "cloud"];
    console.log = (line) => {
      report = JSON.parse(line);
    };
    await import("./matrix.mjs");
    assert.equal(generation, 18);
    assert.equal(video, 12);
    assert.equal(replies, 12);
    assert.equal(report.physicalActions, 0);
    assert.deepEqual(
      report.results.map((r) => [r.lane, r.verified, r.abstained]),
      ["A", "B", "C", "D"].map((lane) => [lane, 4, 2]),
    );
    assert.equal(report.results[0].usage.length, 6);
  },
);
