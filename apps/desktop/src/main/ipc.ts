import { createMarketplaceService, marketplaceSkillMounts } from "@duya/plugin/node";
import type { MarketplacePort } from "@duya/plugin";
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, shell, type IpcMainInvokeEvent } from "electron";
import { ipc, type Theme } from "../shared/ipc-contract";
import type { createKernelHost } from "./kernel-host";
import { runDesktopMenuAction } from "./menu-actions";
import { rendererUrl } from "./window";

export function registerHostIpc(current: () => BrowserWindow | undefined, kernel: ReturnType<typeof createKernelHost>): void {
  const handle = (channel: string, run: (...args: unknown[]) => unknown) => {
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      const win = current();
      if (!win || event.sender !== win.webContents || event.senderFrame !== event.sender.mainFrame || event.senderFrame?.url !== rendererUrl) {
        throw new Error("Host functions are limited to the Duya window");
      }
      return run(...args);
    });
  };
  let marketplace: MarketplacePort | undefined;
  const localMarketplace = () => {
    const dataDir = kernel.localPluginDataDir();
    return marketplace ??= createMarketplaceService({ dataDir });
  };
  handle(ipc.marketplaceSkillMounts, () => marketplaceSkillMounts(kernel.localPluginDataDir()));
  handle(ipc.marketplaceList, () => localMarketplace().list());
  handle(ipc.marketplaceInstall, (id, version) => {
    if (typeof id !== "string" || typeof version !== "string") throw new Error("Invalid marketplace selection");
    return localMarketplace().install(id, version);
  });
  handle(ipc.endpoint, () => kernel.getEndpoint());
  handle(ipc.restart, () => kernel.restart());
  handle(ipc.pickDirectory, async () => {
    const owner = current();
    if (!owner) return null;
    const selected = await dialog.showOpenDialog(owner, { properties: ["openDirectory"] });
    return selected.canceled ? null : selected.filePaths[0] ?? null;
  });
  handle(ipc.openExternal, async (value) => {
    if (typeof value !== "string" || value.length > 4096) throw new Error("Invalid URL");
    const url = new URL(value);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) throw new Error("Only HTTP(S) links can be opened");
    await shell.openExternal(url.href);
  });
  handle(ipc.meta, () => ({ version: app.getVersion(), platform: process.platform, isDev: !app.isPackaged,
    localCodingDev: !app.isPackaged && process.env.DUYA_DEV_LOCAL_CODING === "1" && !process.env.DUYA_KERNEL_WS_URL,
    localMarketplace: !process.env.DUYA_KERNEL_WS_URL }));
  handle(ipc.menuAction, (action) => {
    const owner = current();
    if (owner) return runDesktopMenuAction(owner, action);
  });
  handle(ipc.theme, (value) => {
    if (!["system", "light", "dark"].includes(String(value))) throw new Error("Invalid theme");
    nativeTheme.themeSource = value as Theme;
  });
}
