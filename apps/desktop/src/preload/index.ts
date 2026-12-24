import { contextBridge, ipcRenderer } from "electron";
import { ipc, type DuyaHostApi } from "../shared/ipc-contract";

const api: DuyaHostApi = {
  kernel: { getEndpoint: () => ipcRenderer.invoke(ipc.endpoint), restart: () => ipcRenderer.invoke(ipc.restart) },
  pluginService: (id, operation, payload) => ipcRenderer.invoke(ipc.pluginService, id, operation, payload),
  protectedSession: input => ipcRenderer.invoke(ipc.protectedSession, input),
  modelCatalog: {
    list: force => ipcRenderer.invoke(ipc.modelCatalog, force),
    setEnabled: (key, enabled) => ipcRenderer.invoke(ipc.modelEnabled, key, enabled),
    activate: id => ipcRenderer.invoke(ipc.modelActivate, id),
  },
  marketplaceSkillMounts: () => ipcRenderer.invoke(ipc.marketplaceSkillMounts),
  remoteMcp: {
    list: refreshPreset => ipcRenderer.invoke(ipc.remoteMcpList, refreshPreset),
    connect: input => ipcRenderer.invoke(ipc.remoteMcpConnect, input),
    reconnect: (id, token) => ipcRenderer.invoke(ipc.remoteMcpReconnect, id, token),
    setWriteMode: (id, mode) => ipcRenderer.invoke(ipc.remoteMcpSetWriteMode, id, mode),
    disconnect: id => ipcRenderer.invoke(ipc.remoteMcpDisconnect, id),
  },
  installedApps: {
    open: id => ipcRenderer.invoke(ipc.installedAppOpen, id),
    readBinding: handle => ipcRenderer.invoke(ipc.installedAppOp, "readBinding", handle),
    create: handle => ipcRenderer.invoke(ipc.installedAppOp, "create", handle),
    disposeUndelivered: (handle, session) => ipcRenderer.invoke(ipc.installedAppOp, "disposeUndelivered", handle, session),
    send: (handle, session, command, data) => ipcRenderer.invoke(ipc.installedAppOp, "send", handle, session, command, data),
    poll: (handle, session, after) => ipcRenderer.invoke(ipc.installedAppOp, "poll", handle, session, after),
    close: handle => ipcRenderer.invoke(ipc.installedAppOp, "close", handle),
  },
  localHarnesses: { list: () => ipcRenderer.invoke(ipc.harnessList),
    install: () => ipcRenderer.invoke(ipc.harnessInstall),
    mutate: (action, id) => ipcRenderer.invoke(ipc.harnessMutate, action, id) },
  marketplace: { list: () => ipcRenderer.invoke(ipc.marketplaceList),
    listSkills: (id, version, offset) => ipcRenderer.invoke(ipc.marketplaceListSkills, id, version, offset),
    readSkill: (id, version, skill) => ipcRenderer.invoke(ipc.marketplaceReadSkill, id, version, skill),
    install: (id, version) => ipcRenderer.invoke(ipc.marketplaceInstall, id, version) },
  skills: {
    list: () => ipcRenderer.invoke(ipc.skillsList),
    read: id => ipcRenderer.invoke(ipc.skillsRead, id),
    open: (id, reveal) => ipcRenderer.invoke(ipc.skillsOpen, id, reveal),
    uninstallPersonal: id => ipcRenderer.invoke(ipc.skillsUninstallPersonal, id),
    setEnabled: (id, enabled) => ipcRenderer.invoke(ipc.skillsSetEnabled, id, enabled),
  },
  dialog: { pickDirectory: () => ipcRenderer.invoke(ipc.pickDirectory) },
  shell: { openExternal: url => ipcRenderer.invoke(ipc.openExternal, url) },
  app: { getMeta: () => ipcRenderer.invoke(ipc.meta), setThemeSource: theme => ipcRenderer.invoke(ipc.theme, theme),
    runMenuAction: action => ipcRenderer.invoke(ipc.menuAction, action) },
};
if (process.isMainFrame) contextBridge.exposeInMainWorld("duyaHost", api);
