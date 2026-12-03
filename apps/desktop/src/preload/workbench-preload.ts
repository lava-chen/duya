import { contextBridge, ipcRenderer } from "electron";
import type { WorkbenchKernelAPI } from "../contracts/workbench-kernel";

const workbenchKernel: WorkbenchKernelAPI = {
  connect: () => ipcRenderer.invoke("workbench-kernel:connect"),
  call: (id, operation, payload) => ipcRenderer.invoke("workbench-kernel:call", id, operation, payload),
  watch: (id, key, request) => ipcRenderer.invoke("workbench-kernel:watch", id, key, request),
  unwatch: (id, key) => ipcRenderer.invoke("workbench-kernel:unwatch", id, key),
  close: (id) => ipcRenderer.invoke("workbench-kernel:close", id),
  onEvent: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: unknown) => callback(payload);
    ipcRenderer.on("workbench-kernel:event", handler);
    return () => ipcRenderer.removeListener("workbench-kernel:event", handler);
  },
};

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld("electronAPI", {
    workbenchKernel,
    plugin: { getActivationPayload: () => ipcRenderer.invoke("duya:plugins:get-activation-payload") },
  });
}
