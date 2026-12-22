import { app, BrowserWindow, nativeTheme, screen } from "electron";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const rendererFile = join(__dirname, "../dist/index.html");
const devPort = /^[1-9]\d{0,4}$/.test(process.env.DUYA_DEV_PORT ?? "") && Number(process.env.DUYA_DEV_PORT) <= 65535
  ? Number(process.env.DUYA_DEV_PORT) : 3000;
export const rendererUrl = process.env.DUYA_WORKBENCH_DEV === "1"
  ? `http://127.0.0.1:${devPort}/`
  : pathToFileURL(rendererFile).href;

export function openWindow(): BrowserWindow {
  const stateDir = app.getPath("userData"), state = join(stateDir, "desktop-window.json");
  let bounds: Partial<Electron.Rectangle> = {};
  try {
    const saved = JSON.parse(readFileSync(state, "utf8"));
    if (["x", "y", "width", "height"].every(k => Number.isSafeInteger(saved[k]))) {
      const display = screen.getDisplayMatching(saved);
      const area = display.workArea;
      if (saved.x >= area.x && saved.y >= area.y &&
          saved.x + 80 < area.x + area.width && saved.y + 80 < area.y + area.height &&
          saved.width >= 700 && saved.height >= 500) {
        bounds = { x: saved.x, y: saved.y, width: Math.min(saved.width, area.width), height: Math.min(saved.height, area.height) };
      }
    }
  } catch { /* Missing or malformed local preferences do not prevent launch. */ }
  const mac = process.platform === "darwin";
  // Native caption rendering requires a real window system, unlike CI headless smoke runs.
  const useCaptionOverlay = !mac && !app.commandLine.hasSwitch("headless");

  const overlay = () => ({
    height: 40,
    color: nativeTheme.shouldUseDarkColors ? "#1f1f1f" : "#fafafa",
    symbolColor: nativeTheme.shouldUseDarkColors ? "#e6e6e6" : "#262626",
  });
  const window = new BrowserWindow({
    width: 1120, height: 820, ...bounds, minWidth: 700, minHeight: 500, show: false, title: "Duya",
    titleBarStyle: "hidden", autoHideMenuBar: true,
    ...(mac ? { trafficLightPosition: { x: 12, y: 13 } } : useCaptionOverlay ? { titleBarOverlay: overlay() } : {}),
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false,
    },
  });
  window.setMenuBarVisibility(false);
  if (useCaptionOverlay) {
    const updateOverlay = () => { if (!window.isDestroyed()) window.setTitleBarOverlay(overlay()); };
    nativeTheme.on("updated", updateOverlay);
    window.once("closed", () => nativeTheme.removeListener("updated", updateOverlay));
  }
  if (process.platform !== "darwin") {
    window.webContents.on("before-input-event", (event, input) => {
      if (input.type === "keyDown" && input.control && !input.alt && !input.shift && input.key.toLowerCase() === "w") {
        event.preventDefault();
        window.close();
      }
    });
  }
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const guard = (event: Electron.Event, url: string) => { if (url !== rendererUrl) event.preventDefault(); };
  window.webContents.on("will-navigate", guard);
  window.webContents.on("will-redirect", guard);
  window.once("ready-to-show", () => window.show());
  window.once("close", () => {
    try {
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(state, JSON.stringify(window.getNormalBounds()), { mode: 0o600 });
    } catch { /* Window geometry is best-effort. */ }
  });
  void window.loadURL(rendererUrl).catch(error => { console.error("Could not load Duya:", error); app.exit(1); });
  return window;
}
