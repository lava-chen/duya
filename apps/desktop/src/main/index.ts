import { app, type BrowserWindow } from "electron";
import { readFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { registerHostIpc } from "./ipc";
import { createKernelHost } from "./kernel-host";
import { desktopLocalHarnesses } from "./local-harnesses";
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
function privateAppOptIn() {
  if (process.platform !== "linux" || !app.isPackaged || process.env.DUYA_KERNEL_BIN?.trim() ||
      process.env.DUYA_INTERNAL_LINUX_APP_CONTROL !== "1") return undefined;
  try {
    const location = join(process.resourcesPath, "bin", "kernel-candidate.json");
    const metadata = lstatSync(location);
    if (!metadata.isFile() || metadata.size > 16_384) return undefined;
    const pin = JSON.parse(readFileSync(location, "utf8"));
    if (pin.schema !== 1 || pin.platform !== "linux" || pin.arch !== process.arch ||
        pin.file !== kernelBinaryName || typeof pin.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(pin.sha256)) return undefined;
    return { expectedExecutableSha256: pin.sha256, privateLinuxAppControl: true as const };
  } catch { return undefined; }
}
const kernel = createKernelHost(binary, privateAppOptIn());
const localHarnesses = desktopLocalHarnesses(kernel);
const remoteMcp = desktopRemoteMcp(kernel);
const services = desktopPluginServices(kernel, remoteMcp);
let window: BrowserWindow | undefined;
let quitting = false;
const traceShutdown = process.env.DUYA_TEST_TRACE_SHUTDOWN === "1";
async function shutdownPhase(label: string, run: () => Promise<unknown>) {
  if (traceShutdown) process.stderr.write(`DUYA_TEST_SHUTDOWN ${label} start\n`);
  try {
    await run();
    if (traceShutdown) process.stderr.write(`DUYA_TEST_SHUTDOWN ${label} done\n`);
  } catch (error) {
    if (traceShutdown) process.stderr.write(`DUYA_TEST_SHUTDOWN ${label} failed\n`);
    throw error;
  }
}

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
    registerHostIpc(() => window, kernel, remoteMcp, services, localHarnesses);
    services.start();
    show();
    app.on("activate", show);
  }).catch(error => { console.error("Could not start Duya:", error); app.exit(1); });
  app.on("window-all-closed", () => { if (process.platform !== "darwin" && !services.keepRunning()) app.quit(); });
  app.on("before-quit", event => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    void shutdownPhase("services", () => services.stop()).catch(() => {})
      .then(() => shutdownPhase("remote-mcp", () => remoteMcp.shutdown()).catch(() => {}))
      .then(() => shutdownPhase("kernel", () => kernel.stop()))
      .finally(() => app.quit());
  });
}
