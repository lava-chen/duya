// Run under Xvfb. Only the bundled synthetic window can be selected.
const { _electron } = require("playwright");
const assert = require("node:assert/strict");
const { join, resolve } = require("node:path");
const { mkdtempSync, rmSync } = require("node:fs");
const root = mkdtempSync("/tmp/duya-live-adapter-");
(async () => {
  const env = {
    ...process.env,
    HOME: root,
    DUYA_DATA_ROOT: root,
    DUYA_REALTIME_GEMINI_API_KEY: "test-only",
    DUYA_KERNEL_BIN: resolve("kernel/target/debug/duya-kerneld"),
  };
  for (const name of ["DUYA_KERNEL_SOCKET", "DUYA_WORKBENCH_DEV", "WAYLAND_DISPLAY", "DUYA_DATA_DIR"])
    delete env[name];
  const jwt =
    "e30." +
    Buffer.from(
      JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } }),
    ).toString("base64url") +
    ".fixture";
  require("node:fs").writeFileSync(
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
  const app = await _electron.launch({
    executablePath: require("electron"),
    env,
    args: [
      "--ozone-platform=x11",
      "--use-fake-device-for-media-stream",
      "--user-data-dir=" + root,
      resolve("apps/desktop"),
    ],
  });
  try {
    const shell = await app.firstWindow();
    shell.setDefaultTimeout(10000);
    await shell.locator(".duya-app-menu-trigger").first().click();
    await shell.getByText("Duya Live", { exact: true }).first().click();
    const p = app.windows().find((w) => w !== shell) || (await app.waitForEvent("window", { timeout: 6000 }));
    p.setDefaultTimeout(8000);
    p.on("pageerror", (e) => {
      throw e;
    });
    await p.locator("#route").selectOption("hybrid");
    await app.evaluate(
      async ({ BrowserWindow, dialog, desktopCapturer }, file) => {
        const sample = (globalThis.sample = new BrowserWindow({ width: 460, height: 320 }));
        await sample.loadFile(file);
        // Xvfb has no window manager. Supply only the known sample WebFrame.
        desktopCapturer.getSources = async () => {
          const frame = sample.webContents.mainFrame;
          Object.defineProperty(frame, "id", { value: sample.getMediaSourceId(), configurable: true });
          return [frame];
        };
        dialog.showMessageBox = async () => ({ response: 1 });
        const stats = (globalThis.stats = { audio: 0, video: 0, text: 0, closed: 0, tool: 0 });
        globalThis.fetch = async (url, init) => {
          if (
            String(url) !== "https://chatgpt.com/backend-api/codex/responses" ||
            !String(init?.body).includes("data:image/jpeg;base64,")
          )
            throw Error("Unexpected fixture request");
          stats.plans = (stats.plans ?? 0) + 1;
          const text = "Luna fixture reply";
          const item = { type: "message", id: "msg_1", content: [{ type: "output_text", text }] };
          const chunks = [
            { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1" } },
            { type: "response.output_text.delta", output_index: 0, delta: text },
            { type: "response.output_item.done", output_index: 0, item },
            {
              type: "response.completed",
              response: { status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1 } },
            },
          ];
          return new Response(chunks.map((chunk) => "data: " + JSON.stringify(chunk) + "\n\n").join(""), {
            headers: { "content-type": "text/event-stream" },
          });
        };
        globalThis.WebSocket = class extends EventTarget {
          readyState = 1;
          bufferedAmount = 0;
          constructor(url) {
            super();
            if (new URL(url).searchParams.get("key") !== "test-only") throw Error("Unexpected key");
            globalThis.wire = this;
            queueMicrotask(() => this.dispatchEvent(new Event("open")));
          }
          reply(data) {
            this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) }));
          }
          send(raw) {
            const { setup, realtimeInput, toolResponse } = JSON.parse(raw);
            if (setup) this.reply({ setupComplete: {} });
            if (realtimeInput?.audio?.mimeType === "audio/pcm;rate=16000") stats.audio++;
            if (realtimeInput?.video?.mimeType === "image/jpeg") stats.video++;
            if (realtimeInput?.text) {
              stats.text++;
              this.reply({
                serverContent: {
                  outputTranscription: { text: "adapter reply" },
                  modelTurn: {
                    parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAAAAA==" } }],
                  },
                },
                toolCall: {
                  functionCalls: [{ name: "point", id: "t" + stats.text, args: { x: 250, y: 500 } }],
                },
              });
            }
            if (toolResponse?.functionResponses[0].response.shown) stats.tool++;
          }
          close() {
            this.readyState = 3;
            stats.closed++;
          }
        };
      },
      join(__dirname, "sample.html"),
    );
    await p.locator("#mic").check();
    await p.locator("#start").click();
    await p.locator("#capture").click();
    try {
      await p.waitForFunction(() => document.querySelector("#frames").textContent.startsWith("2 "));
    } catch (e) {
      console.error(await p.locator("#status").innerText(), await app.evaluate(() => globalThis.stats));
      throw e;
    }
    await p.locator("#mute").click();
    await p.getByText("取消静音", { exact: true }).waitFor();
    await p.locator("#mute").click();
    await p.locator("#text").fill("test");
    await p.locator("#send").click();
    await p.locator("#answer").getByText("adapter reply").waitFor();
    await p
      .locator("#answer")
      .getByText(/Luna fixture reply/)
      .waitFor();
    await p.locator("#marker").waitFor();
    await app.evaluate(() => globalThis.wire.reply({ serverContent: { interrupted: true } }));
    await p.locator("#marker").waitFor({ state: "hidden" });
    await app.evaluate(() => globalThis.wire.dispatchEvent(new Event("close")));
    await p.waitForFunction(() => document.querySelector("#preview").srcObject === null);
    const stats = await app.evaluate(() => globalThis.stats);
    assert(
      stats.plans === 1 &&
        stats.audio > 0 &&
        stats.video >= 2 &&
        stats.tool === 1 &&
        stats.closed === 1 &&
        stats.text === 1,
      JSON.stringify(stats),
    );
    console.log("PASS built Desktop entry + ModelRuntime + Gemini protocol (simulated socket)", stats);
  } finally {
    await app.close();
  }
})()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => rmSync(root, { recursive: true, force: true }));
