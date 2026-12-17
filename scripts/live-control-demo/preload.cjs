"use strict";
const {contextBridge,ipcRenderer}=require("electron");
contextBridge.exposeInMainWorld("qa",{
 ready:()=>ipcRenderer.invoke("qa:ready"),
 run:text=>ipcRenderer.invoke("qa:run",text),
 stop:()=>ipcRenderer.invoke("qa:stop"),
 preview:fn=>ipcRenderer.on("qa:preview",(_e,s)=>fn(s)),
});
