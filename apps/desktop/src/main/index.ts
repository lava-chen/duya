import { app, type BrowserWindow } from "electron";
import { join } from "node:path";
import { registerHostIpc } from "./ipc";
import { createKernelHost } from "./kernel-host";
import { desktopPluginServices } from "./memory-service";
import { installMenu } from "./menu";
import { desktopRemoteMcp } from "./remote-mcp";
import { openWindow } from "./window";
import { applyPackagedProfile } from "./packaged-profile";

// Select packaged identity before creating services or taking the instance lock.
applyPackagedProfile(app);

// Secure custom schemes must be registered before Electron becomes ready.
require("../../live/workbench.cjs").registerLive();

const kernelBinaryName = process.platform === "win32" ? "duya-kerneld.exe" : "duya-kerneld";
const binary = process.env.DUYA_KERNEL_BIN?.trim() || (app.isPackaged
  ? join(process.resourcesPath, "bin", kernelBinaryName)
  : join(__dirname, "../../../kernel/target/debug", kernelBinaryName));
const kernel = createKernelHost(binary);
const remoteMcp = desktopRemoteMcp(kernel);
const services = desktopPluginServices(kernel);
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
    registerHostIpc(() => window, kernel, remoteMcp, services);
    services.start();
    show();
    app.on("activate", show);
  }).catch(error => { console.error("Could not start Duya:", error); app.exit(1); });
  app.on("window-all-closed", () => { if (process.platform !== "darwin" && !services.keepRunning()) app.quit(); });
  app.on("before-quit", event => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    void services.stop().catch(() => {}).then(() => remoteMcp.shutdown().catch(() => {})).then(() => kernel.stop()).finally(() => app.quit());
  });
}
