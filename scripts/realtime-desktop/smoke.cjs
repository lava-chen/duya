"use strict";
const assert = require("node:assert/strict");
const { _electron } = require("playwright");
const { join } = require("node:path");

(async () => {
  const env = { ...process.env };
  delete env.DUYA_REALTIME_GEMINI_API_KEY;
  const app = await _electron.launch({
    executablePath: require("electron"),
    args: ["--ozone-platform=x11", join(__dirname, "main.cjs")],
    env,
    timeout: 12_000,
  });
  try {
    const page = await app.firstWindow({ timeout: 8_000 });
    page.setDefaultTimeout(5000);
    const requests = [];
    page.on("request", event => { if (!event.url().startsWith("duya-live://")) requests.push(event.url()); });
    const start = page.getByRole("button", { name: "运行本地演示" });
    const stop = page.getByRole("button", { name: "停止", exact: true });
    const answer = page.locator("#answer");
    const reply = /没有向模型或网络发送数据/;
    for (const input of ["first fixture turn", "after stop and restart"]) {
      await start.click();
      await page.getByText("本地演示运行中", { exact: true }).waitFor();
      assert.equal(await page.locator("video").isVisible(), false);
      await page.locator("#text").fill(input);
      await page.locator("#send").click();
      await answer.getByText(reply).waitFor();
      await page.waitForFunction(() => document.getElementById("text").value === "");
      await stop.click();
      await page.getByText("已停止", { exact: true }).waitFor();
      assert.equal(await page.locator("#send").isDisabled(), true);
      assert.equal(await page.evaluate(() => window.live.send({ type: "text", text: "must not send" })), false);
    }
    await start.click();
    await page.getByText("本地演示运行中", { exact: true }).waitFor();
    await page.reload();
    await page.getByText("已停止", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.live.send({ type: "text", text: "stale session" })), false);
    await start.click();
    await page.getByText("本地演示运行中", { exact: true }).waitFor();
    await stop.click();
    assert.deepEqual(requests, []);
    console.log("PASS Electron fixture: start, get IPC transcript, send, stop, restart and reload cleanup; no remote requests observed.");
  } finally {
    await app.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
