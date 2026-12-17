"use strict";
const {ipcRenderer}=require("electron");
window.addEventListener("DOMContentLoaded",()=>{
  const fields=[...document.querySelectorAll("input")];
  const trusted=new Set();
  for(const field of fields) for(const kind of ["pointerdown","focus","keydown","input"]) field.addEventListener(kind,event=>{
    if(event.isTrusted) trusted.add(field.id+":"+kind);
    ipcRenderer.send("fixture",{focused:document.activeElement.id,search:fields[0].value,notes:fields[1].value,trusted:[...trusted]});
  });
});
