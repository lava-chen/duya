"use strict";
const assert = require("node:assert/strict");
const { _electron } = require("playwright");
const { join } = require("node:path");
(async () => {
  const env = { ...process.env };
  delete env.DUYA_REALTIME_GEMINI_API_KEY;
  const app = await _electron.launch({
    executablePath: require("electron"),
    args: ["--ozone-platform=x11", join(__dirname, "main.cjs"), "--workbench"],
    env,
    timeout: 15000,
  });
  try {
    const p = await app.firstWindow();
    p.setDefaultTimeout(6500);
    p.on("pageerror", (e) => {
      throw e;
    });
    const start = async () => {
      await p.locator("#start").click();
      await p.locator("#capture").click();
      await p.waitForFunction(() => document.querySelector("#frames").textContent.startsWith("2 "));
      assert.deepEqual(
        await p.evaluate(() => {
          const stream = document.querySelector("video").srcObject;
          window.track = stream.getVideoTracks()[0];
          return stream.getTracks().map((t) => t.kind);
        }),
        ["video"],
      );
    };
    await start();
    await p.locator("#compact").click();
    await p.waitForFunction(() => innerHeight < 140);
    if (process.env.DUYA_LIVE_SCREENSHOTS)
      await p.screenshot({ path: join(process.env.DUYA_LIVE_SCREENSHOTS, "compact.png") });
    await p.locator("#compact").click();
    await p.waitForFunction(() => innerHeight > 400);
    await p.locator("#text").fill("标一下");
    await p.locator("#send").click();
    await p.locator("#marker").waitFor();
    if (process.env.DUYA_LIVE_SCREENSHOTS)
      await p.screenshot({ path: join(process.env.DUYA_LIVE_SCREENSHOTS, "workbench.png") });
    await p.locator("#compact").click();
    await p.waitForFunction(() => innerHeight < 140);
    if (process.env.DUYA_LIVE_SCREENSHOTS)
      await p.screenshot({ path: join(process.env.DUYA_LIVE_SCREENSHOTS, "compact.png") });
    await p.locator("#compact").click();
    await p.waitForFunction(() => innerHeight > 400);
    await p.locator("#interrupt").click();
    assert(await p.locator("#marker").isHidden());
    const sample = app.windows().find((win) => win.url().endsWith("sample.html"));
    for (const [command, expected] of [
      ["暂停时钟", "继续时钟"],
      ["继续时钟", "暂停时钟"],
    ]) {
      const last = await p.locator("#frames").textContent();
      await p.waitForFunction((last) => document.querySelector("#frames").textContent !== last, last);
      await p.locator("#text").fill(command);
      await p.locator("#send").click();
      await sample.getByRole("button", { name: expected }).waitFor({ timeout: 3000 });
    }
    await p.keyboard.press("Escape");
    await p.getByText("已停止", { exact: true }).waitFor();
    assert(await p.evaluate(() => window.track.readyState === "ended"));
    await start();
    await app
      .windows()
      .find((win) => win.url().endsWith("sample.html"))
      .close();
    await p.waitForFunction(() => document.querySelector("#preview").hidden);
    assert(await p.evaluate(() => window.track.readyState === "ended"));
    await p.locator("#route").selectOption("gemini");
    await p.locator("#start").click();
    await p.getByText(/尚未配置/).waitFor();
    assert(await p.locator("#capture").isHidden());
    console.log("PASS sample frames, marker, interrupt, Escape, restart, source loss, unavailable key");
  } finally {
    await app.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
