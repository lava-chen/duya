"use strict";

const { app, BrowserWindow, session } = require("electron");
const base = process.env.DUYA_GNOME_FIXTURE_STATE;
const tag = process.env.DUYA_GNOME_FIXTURE_TAG;
if (!base || !/^[0-9a-f]{12}$/.test(tag ?? "")) process.exit(2);
app.setPath("userData", base);
app.setPath("sessionData", base);
app.commandLine.appendSwitch("disable-background-networking");

app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest(({ url }, cb) => cb({ cancel: !url.startsWith("data:") }));
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, cb) => cb(false));
  const title = `Duya GNOME Test ${tag}`;
  const window = new BrowserWindow({
    width: 384, height: 272, useContentSize: true, frame: false, title,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", event => event.preventDefault());
  const document = `<!doctype html><meta charset="UTF-8"><title>${title}</title>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none';script-src 'unsafe-inline';style-src 'unsafe-inline'">
    <style>html,body,#pattern{height:100%;margin:0}#pattern{display:grid;grid-template-columns:1fr 1fr;grid-template-rows:1fr 1fr}span{color:white;font:600 12px system-ui;background:#222;position:fixed;padding:4px}</style>
    <span>${title} · SELECT THIS SYNTHETIC WINDOW ONLY</span>
    <main id="pattern"><div></div><div></div><div></div><div></div></main>
    <script>
    const samples = [[230,35,60],[20,200,50],[35,65,240],[235,185,25]];
    let phase = 0;
    const draw = () => document.querySelectorAll('#pattern div').forEach((e,i) =>
      e.style.background = 'rgb(' + samples[(i + phase) % 4].join(',') + ')');
    draw(); setInterval(() => {phase = (phase + 1) % 4; draw()}, 800);
    </script>`;
  await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(document)}`);
  console.log("DUYA_GNOME_FIXTURE_READY");
}).catch(() => { process.exitCode = 1; app.quit(); });
app.on("window-all-closed", () => app.quit());
