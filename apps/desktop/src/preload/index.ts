import { contextBridge, ipcRenderer } from "electron";
import { ipc, type DuyaHostApi } from "../shared/ipc-contract";
declare const __DUYA_INSTALLED_LPAC_FIXTURE__: boolean;
declare const __DUYA_WINDOWS_SCOPED_OWNER__: boolean;

const api: DuyaHostApi = {
  ...((typeof __DUYA_WINDOWS_SCOPED_OWNER__!=="undefined"&&__DUYA_WINDOWS_SCOPED_OWNER__)||(typeof __DUYA_INSTALLED_LPAC_FIXTURE__!=="undefined"&&__DUYA_INSTALLED_LPAC_FIXTURE__)?{
    windowsScopedHarness:{
      snapshot:()=>ipcRenderer.invoke(ipc.windowsScopedCall,"snapshot"),
      install:()=>ipcRenderer.invoke(ipc.windowsScopedCall,"install"),
      disable:(id:string)=>ipcRenderer.invoke(ipc.windowsScopedCall,"disable",id),
      configureModel:(input:Parameters<NonNullable<DuyaHostApi["windowsScopedHarness"]>["configureModel"]>[0])=>ipcRenderer.invoke(ipc.windowsScopedCall,"configureModel",input),
      create:(id:string,resource:string|null)=>ipcRenderer.invoke(ipc.windowsScopedCall,"create",id,resource),
      resume:(actorId:string)=>ipcRenderer.invoke(ipc.windowsScopedCall,"resume",actorId),
      send:(actorId:string,text:string)=>ipcRenderer.invoke(ipc.windowsScopedCall,"send",actorId,text),
      watch:(actorId:string)=>ipcRenderer.invoke(ipc.windowsScopedCall,"watch",actorId),
      onJournal:(callback:Parameters<NonNullable<DuyaHostApi["windowsScopedHarness"]>["onJournal"]>[0])=>{
        const listener=(_event:unknown,actorId:unknown,event:unknown)=>{
          if(typeof actorId==="string"&&event&&typeof event==="object"&&"actor_id" in event&&event.actor_id===actorId)callback(actorId,event as Parameters<typeof callback>[1]);
        };
        ipcRenderer.on(ipc.windowsScopedJournal,listener);return()=>{ipcRenderer.removeListener(ipc.windowsScopedJournal,listener);};
      },
    },
  }:{}),
  kernel: {
    ...(typeof __DUYA_INSTALLED_LPAC_FIXTURE__ !== "undefined" && __DUYA_INSTALLED_LPAC_FIXTURE__ ? {installedLpacFixture: () => ipcRenderer.invoke("kernel:installedLpacFixture")} : {}),
    getEndpoint: () => ipcRenderer.invoke(ipc.endpoint),
    restart: () => ipcRenderer.invoke(ipc.restart),
    ownerExchange: (session, frame) => ipcRenderer.invoke(ipc.ownerExchange, session, frame),
    ownerClose: session => ipcRenderer.invoke(ipc.ownerClose, session),
    ownerPush: (session,onFrame) => {
      const listener = (_event:unknown, token:unknown, frame:unknown) => {
        if(token===session&&frame&&typeof frame==="object"&&"frame" in frame&&frame.frame==="push")
          onFrame(frame as Parameters<typeof onFrame>[0]);
      };
      ipcRenderer.on(ipc.ownerPush,listener);
      return ()=>{ipcRenderer.removeListener(ipc.ownerPush,listener);};
    },
  },
  pluginService: (id, operation, payload) => ipcRenderer.invoke(ipc.pluginService, id, operation, payload),
  protectedSession: input => ipcRenderer.invoke(ipc.protectedSession, input),
  modelCatalog: {
    list: force => ipcRenderer.invoke(ipc.modelCatalog, force),
    listCapabilities: query => ipcRenderer.invoke(ipc.modelCapabilities, query),
    setEnabled: (key, enabled) => ipcRenderer.invoke(ipc.modelEnabled, key, enabled),
    activate: id => ipcRenderer.invoke(ipc.modelActivate, id),
  },
  marketplaceSkillMounts: () => ipcRenderer.invoke(ipc.marketplaceSkillMounts),
  remoteMcp: {
    manageRepositories: () => ipcRenderer.invoke(ipc.openExternal, "https://github.com/apps/duya-github-connector/installations/new"),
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
  marketplace: { list: () => ipcRenderer.invoke(ipc.marketplaceList),
    listSkills: (id, version, offset) => ipcRenderer.invoke(ipc.marketplaceListSkills, id, version, offset),
    readSkill: (id, version, skill) => ipcRenderer.invoke(ipc.marketplaceReadSkill, id, version, skill),
    install: (id, version) => ipcRenderer.invoke(ipc.marketplaceInstall, id, version) },
  localHarnesses: {
    list: () => ipcRenderer.invoke(ipc.harnessList),
    install: (sourceDir?: string) => sourceDir === undefined
      ? ipcRenderer.invoke(ipc.harnessInstall)
      : ipcRenderer.invoke(ipc.harnessesInstall, sourceDir),
    mutate: (action, id) => ipcRenderer.invoke(ipc.harnessMutate, action, id),
    inspect: sourceDir => ipcRenderer.invoke(ipc.harnessesInspect, sourceDir),
    uninstall: id => ipcRenderer.invoke(ipc.harnessesUninstall, id),
    setEnabled: (id, enabled) => ipcRenderer.invoke(ipc.harnessesSetEnabled, id, enabled),
    sync: () => ipcRenderer.invoke(ipc.harnessesSync),
  },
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
