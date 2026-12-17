"use strict";
const assert = require("node:assert/strict");
const { _electron } = require("playwright");
const { join } = require("node:path");
(async () => {
  const app = await _electron.launch({ executablePath: require("electron"),
    args: ["--ozone-platform=x11", join(__dirname, "observe.cjs")], timeout: 12_000 });
  try {
    await app.firstWindow();
    if (app.windows().length < 2) await app.waitForEvent("window", { timeout: 5000 });
    await Promise.all(app.windows().map(p => p.waitForURL(/(sample|observe)\.html$/, { timeout: 5000 })));
    const target = app.windows().find(p => p.url().endsWith("sample.html"));
    const control = app.windows().find(p => p.url().endsWith("observe.html"));
    control.setDefaultTimeout(5000);
    const start = control.locator("#start");
    const play = async () => {
      assert(await start.isDisabled());
      await control.locator("#consent").check();
      await start.click();
      await control.waitForFunction(() => document.querySelector("video").currentTime > 0.3);
      assert.deepEqual(await control.evaluate(() => {
        const stream = document.querySelector("video").srcObject;
        window.testTrack = stream.getVideoTracks()[0];
        return stream.getTracks().map(t => t.kind);
      }), ["video"]);
    };
    await play();
    await control.locator("#stop").click();
    assert(await control.evaluate(() => window.testTrack.readyState === "ended" && !document.querySelector("video").srcObject));
    await play();
    await control.reload();
    await control.getByText("等待授权").waitFor();
    await play();
    await target.close();
    await control.getByText("测试窗口已断开，共享已停止").waitFor();
    assert(await control.locator("#preview").isHidden());
    console.log("PASS: synthetic WebFrame capture, consent, video only, stop, restart, reload, source loss");
  } finally { await app.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
