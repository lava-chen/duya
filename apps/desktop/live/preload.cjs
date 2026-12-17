"use strict";
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("live", {
  dismiss: () => ipcRenderer.invoke("live:dismiss"),
  shortcut: (enabled) => ipcRenderer.invoke("live:shortcut", enabled),
  layout: (id, compact) => ipcRenderer.invoke("live:layout", id, compact),
  mute: (id, muted) => ipcRenderer.invoke("live:mute", id, muted),
  begin: (mode, mic) => ipcRenderer.invoke("live:begin", mode, mic),
  ready: (id) => ipcRenderer.invoke("live:ready", id),
  stop: (id) => ipcRenderer.invoke("live:stop", id),
  interrupt: (id) => ipcRenderer.invoke("live:interrupt", id),
  send: (input, id) => ipcRenderer.invoke("live:send", id, input),
  onEvent: (callback) => {
    ipcRenderer.on("live:event", (_event, id, value) => callback(value, id));
  },
});
