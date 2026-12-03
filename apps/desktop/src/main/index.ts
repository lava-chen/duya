import { app, type BrowserWindow } from "electron";
import { join } from "node:path";
import { registerHostIpc } from "./ipc";
import { createKernelHost } from "./kernel-host";
import { installMenu } from "./menu";
import { openWindow } from "./window";

const binary = process.env.DUYA_KERNEL_BIN?.trim() || (app.isPackaged
  ? join(process.resourcesPath, "bin", "duya-kerneld")
  : join(__dirname, "../../../kernel/target/debug/duya-kerneld"));
const kernel = createKernelHost(binary);
let window: BrowserWindow | undefined;
let quitting = false;

function show() {
  if (window) { window.show(); window.focus(); return; }
  window = openWindow();
  window.once("closed", () => { window = undefined; });
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => { if (app.isReady()) show(); });
  void app.whenReady().then(() => {
    installMenu();
    registerHostIpc(() => window, kernel);
    show();
    app.on("activate", show);
  }).catch(error => { console.error("Could not start Duya:", error); app.exit(1); });
  app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
  app.on("before-quit", event => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    void kernel.stop().finally(() => app.quit());
  });
}
