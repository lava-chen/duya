"use strict";
const { app, BrowserWindow, ipcMain } = require("electron");
const { writeFileSync, renameSync } = require("node:fs");
app.whenReady().then(() => {
  const w = new BrowserWindow({ x: 0, y: 0, width: 720, height: 360, frame: false, show: false, backgroundColor: "#f4f6fa",
    webPreferences: { contextIsolation: true, sandbox: true, preload: __dirname+"/fixture-preload.cjs" } });
  ipcMain.on("fixture", (ev, data) => {
    if (ev.sender !== w.webContents || ev.senderFrame !== w.webContents.mainFrame) return;
    const dst = process.env.DUYA_FIXTURE_RECEIPT;
    writeFileSync(dst+".tmp", JSON.stringify(data), {mode:0o600});
    renameSync(dst+".tmp",dst);
  });
  w.once("ready-to-show",()=>w.show());
  w.loadFile(__dirname+"/fixture.html");
});
app.on("window-all-closed", () => app.quit());
