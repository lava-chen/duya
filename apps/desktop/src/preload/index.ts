import { contextBridge, ipcRenderer } from "electron";
import { ipc, type DuyaHostApi } from "../shared/ipc-contract";

const api: DuyaHostApi = {
  kernel: { getEndpoint: () => ipcRenderer.invoke(ipc.endpoint), restart: () => ipcRenderer.invoke(ipc.restart) },
  marketplaceSkillMounts: () => ipcRenderer.invoke(ipc.marketplaceSkillMounts),
  remoteMcp: {
    list: () => ipcRenderer.invoke(ipc.remoteMcpList),
    connect: input => ipcRenderer.invoke(ipc.remoteMcpConnect, input),
    reconnect: (id, token) => ipcRenderer.invoke(ipc.remoteMcpReconnect, id, token),
    setGitHubMode: (id, mode) => ipcRenderer.invoke(ipc.remoteMcpSetGitHubMode, id, mode),
    disconnect: id => ipcRenderer.invoke(ipc.remoteMcpDisconnect, id),
  },
  marketplace: { list: () => ipcRenderer.invoke(ipc.marketplaceList),
    install: (id, version) => ipcRenderer.invoke(ipc.marketplaceInstall, id, version) },
  dialog: { pickDirectory: () => ipcRenderer.invoke(ipc.pickDirectory) },
  shell: { openExternal: url => ipcRenderer.invoke(ipc.openExternal, url) },
  app: { getMeta: () => ipcRenderer.invoke(ipc.meta), setThemeSource: theme => ipcRenderer.invoke(ipc.theme, theme),
    runMenuAction: action => ipcRenderer.invoke(ipc.menuAction, action) },
};
if (process.isMainFrame) contextBridge.exposeInMainWorld("duyaHost", api);
