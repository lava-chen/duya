import { contextBridge, ipcRenderer } from "electron";
import { ipc, type DuyaHostApi } from "../shared/ipc-contract";

const api: DuyaHostApi = {
  kernel: { getEndpoint: () => ipcRenderer.invoke(ipc.endpoint), restart: () => ipcRenderer.invoke(ipc.restart) },
  marketplaceSkillMounts: () => ipcRenderer.invoke(ipc.marketplaceSkillMounts),
  marketplace: { list: () => ipcRenderer.invoke(ipc.marketplaceList),
    install: (id, version) => ipcRenderer.invoke(ipc.marketplaceInstall, id, version) },
  dialog: { pickDirectory: () => ipcRenderer.invoke(ipc.pickDirectory) },
  shell: { openExternal: url => ipcRenderer.invoke(ipc.openExternal, url) },
  app: { getMeta: () => ipcRenderer.invoke(ipc.meta), setThemeSource: theme => ipcRenderer.invoke(ipc.theme, theme),
    runMenuAction: action => ipcRenderer.invoke(ipc.menuAction, action) },
};
if (process.isMainFrame) contextBridge.exposeInMainWorld("duyaHost", api);
