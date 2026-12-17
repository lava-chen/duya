"use strict";
// Deliberately separate from main.cjs: no model bridge, device capture or OS picker.
const { app, BrowserWindow, session } = require("electron");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
delete process.env.DUYA_REALTIME_GEMINI_API_KEY;
const temp = mkdtempSync(join(tmpdir(), "duya-observe-"));
app.setPath("userData", temp);
process.on("exit", () => rmSync(temp, { force: true, recursive: true }));

app.whenReady().then(async () => {
  const isolated = session.fromPartition("duya-observe");
  isolated.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] },
    (_details, callback) => callback({ cancel: true }));
  isolated.setPermissionCheckHandler(() => false);
  // Electron 44 sends an empty mediaTypes list for display media. Deny cameras and microphones.
  isolated.setPermissionRequestHandler((wc, permission, callback, details) => callback(
    permission === "media" && details.mediaTypes?.length === 0 && details.isMainFrame &&
    !control.isDestroyed() && wc === control.webContents && details.requestingUrl === page("observe.html")));
  const make = (width, height, x) => {
    const w = new BrowserWindow({ width, height, x, y: 80, autoHideMenuBar: true,
      webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true, session: isolated } });
    w.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    w.webContents.on("will-navigate", e => e.preventDefault());
    return w;
  };
  const page = name => pathToFileURL(join(__dirname, name)).href;
  const target = make(440, 285, 680);
  const control = make(600, 610, 60);
  control.on("closed", () => { if (!target.isDestroyed()) target.close(); });
  let lost = false;
  const revoke = () => {
    if (lost) return;
    lost = true;
    if (!target.isDestroyed()) target.destroy();
  };
  target.webContents.on("render-process-gone", revoke);
  isolated.setDisplayMediaRequestHandler((req, callback) => {
    if (lost || target.isDestroyed() || control.isDestroyed() || !req.userGesture ||
        !req.videoRequested || req.audioRequested || req.frame !== control.webContents.mainFrame ||
        req.frame.url !== page("observe.html") || target.webContents.getURL() !== page("sample.html")) {
      return callback({});
    }
    callback({ video: target.webContents.mainFrame });
  });
  await target.loadURL(page("sample.html"));
  target.webContents.on("did-start-navigation", revoke);
  await control.loadURL(page("observe.html"));
});
app.on("window-all-closed", () => app.quit());
