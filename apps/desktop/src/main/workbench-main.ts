import { app, BrowserWindow, ipcMain } from "electron";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveDesktopActivationPayload } from "./ipc/activation-payload";
import { registerWorkbenchKernelHandlers } from "./ipc/workbench-kernel-handlers";

const rendererFile = join(__dirname, "../../dist/index.html");
const rendererUrl = process.env.DUYA_WORKBENCH_DEV === "1"
  ? "http://127.0.0.1:3000/"
  : pathToFileURL(rendererFile).href;
const dataDir = process.env.DUYA_DATA_ROOT?.trim() || join(homedir(), ".duya");
let workbench: BrowserWindow | null = null;

function createWorkbench(): void {
  const window = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 760,
    minHeight: 520,
    show: false,
    title: "Duya Workbench",
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
    },
  });
  workbench = window;

  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const guardNavigation = (event: Electron.Event, url: string) => {
    if (url !== rendererUrl) event.preventDefault();
  };
  window.webContents.on("will-navigate", guardNavigation);
  window.webContents.on("will-redirect", guardNavigation);
  window.once("ready-to-show", () => window.show());
  window.once("closed", () => { if (workbench === window) workbench = null; });
  void window.loadURL(rendererUrl).catch((error: unknown) => {
    console.error("Could not load Duya Workbench:", error);
    app.exit(1);
  });
}

app.whenReady().then(() => {
  const trustedFrame = (event: Electron.IpcMainInvokeEvent): boolean =>
    !!workbench && event.sender === workbench.webContents &&
    event.senderFrame === event.sender.mainFrame && event.senderFrame?.url === rendererUrl;
  registerWorkbenchKernelHandlers(trustedFrame);
  ipcMain.handle("duya:plugins:get-activation-payload", (event) => {
    if (!trustedFrame(event)) throw new Error("Workbench bridge is limited to the main window");
    try {
      const workspace = process.env.DUYA_WORKBENCH_PROJECT?.trim();
      return { success: true, data: resolveDesktopActivationPayload({ dataDir, cwd: workspace }) };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  createWorkbench();
  app.on("activate", () => { if (!workbench) createWorkbench(); });
}).catch((error: unknown) => {
  console.error("Could not start Duya Workbench:", error);
  app.exit(1);
});

app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
