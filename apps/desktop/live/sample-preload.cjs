const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("clockDemo", {
  onCommand: (callback) => {
    ipcRenderer.on("clock:command", (_event, id, command) => callback(id, command));
  },
  report: (id, paused, x, y) => ipcRenderer.send("clock:result", id, paused, x, y),
});
