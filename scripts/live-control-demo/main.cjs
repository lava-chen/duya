"use strict";
const {app,BrowserWindow,ipcMain}=require("electron");
const fs=require("node:fs");
const {join}=require("node:path");
const {tmpdir,homedir}=require("node:os");
const {spawn}=require("node:child_process");
const rl=require("node:readline");
const dir=fs.mkdtempSync(join(tmpdir(),"duya-control-demo-"));
app.setPath("userData",join(dir,"ui"));
fs.writeFileSync(join(dir,"server.xauth"),"",{mode:0o600,flag:"wx"});
let win, child, preview, used=false, stopped=false, started, final, controller=new AbortController();
function stop(){
  stopped=true;
  controller.abort();
  if(child?.pid){try{process.kill(-child.pid,"SIGTERM")}catch{}}
}
app.on("before-quit",stop);
process.on("exit",()=>{stop();fs.rmSync(dir,{recursive:true,force:true})});
app.on("window-all-closed",()=>app.quit());
function activate(){
  const env={...process.env,ELECTRON_RUN_AS_NODE:"1"};
  delete env.DISPLAY;delete env.WAYLAND_DISPLAY;delete env.XAUTHORITY;
  child=spawn("/usr/bin/xvfb-run",["-a","-f",join(dir,"server.xauth"),"-s","-screen 0 720x360x24 -nolisten tcp -auth "+join(dir,"server.xauth"),process.execPath,join(__dirname,"worker.cjs"),process.execPath,dir],{env,detached:true,stdio:["pipe","pipe","inherit"]});
  child.stdin.on("error",()=>{});
  started=new Promise(resolve=>{
    child.once("exit",()=>{resolve(false);final?.(false)});
    child.once("error",()=>{resolve(false);final?.(false)});
    rl.createInterface({input:child.stdout}).on("line",line=>{
      let r;try{r=JSON.parse(line)}catch{return}
      if(r.error){resolve(false);final?.(false);return}
      if(typeof r.preview!=="string"||r.preview.length>350000||stopped)return;
      preview=r.preview;
      win?.webContents.send("qa:preview",preview);
      resolve(true);
      if(r.verified)final?.(true);
    });
  });
  return started;
}
function check(ev){
  if(ev.sender!==win.webContents||ev.senderFrame!==win.webContents.mainFrame)throw Error("Unexpected sender");
}
async function identify(prompt, text, screenshot) {
  const [{ModelRuntime},{FileAccountStore}]=await Promise.all([import("@duya/ai"),import("../../packages/client/dist/host/account-store.js")]);
  const endpoint="https://chatgpt.com/backend-api", providerId="openai-codex";
  const store=new FileAccountStore(join(homedir(),".duya"));
  const accounts=(await store.list()).filter(a=>a.providerId===providerId&&a.status==="ready");
  if(accounts.length!==1)throw Error("没有可用的 Duya OpenAI Codex 登录。");
  const {accountId}=accounts[0];
  const runtime=new ModelRuntime({read:id=>id===accountId?store.read(id):Promise.resolve(undefined),modify:async()=>{throw Error("Read only")},delete:async()=>{throw Error("Read only")}});
  const result=await runtime.complete({id:"duya-live-isolated-control",providerId,modelId:"gpt-6-luna",accountId,baseUrlOverride:endpoint},{
    messages:[{role:"user",content:[{type:"text",text:"Visible synthetic QA screen. If the requested action is only entering the exact string "+JSON.stringify(text)+" into the visible Search projects field, return exactly SEARCH. Otherwise return NONE. User request: "+JSON.stringify(prompt)},{type:"image",url:"data:image/jpeg;base64,"+screenshot,mimeType:"image/jpeg"}]}],
    reasoningEffort:"low",maxTokens:128,
  },{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(30000)]),requiredModelEndpoint:endpoint});
  return result.content.filter(x=>x.type==="text").map(x=>x.text).join("").trim()==="SEARCH";
}
ipcMain.handle("qa:ready",async e=>{check(e);if(stopped)return null;return await (started??activate())?preview:null});
ipcMain.handle("qa:stop",e=>{check(e);stop();});
ipcMain.handle("qa:run",async (e,value)=>{
  check(e);
  if(stopped||used||!preview||typeof value!=="string"||value.length>120)return "窗口未准备好，或本次授权已使用。";
  const prompt=value.trim();
  const match=/^(?:在搜索框输入|在搜索框里输入|搜索框输入)\s+([a-z0-9][a-z0-9 _.\-]{0,39})$/i.exec(prompt);
  if(!match)return "此隔离验收只支持「在搜索框输入 hello」这类指令，不能打开其他应用。";
  const text=match[1], basePreview=preview;
  used=true;
  try {
    if(!await identify(prompt,text,basePreview))return "真实模型没有确认搜索框，未执行。";
    if(stopped||controller.signal.aborted||preview!==basePreview)return "已停止或画面已变化，未执行。";
    const done=new Promise(resolve=>{final=resolve;setTimeout(()=>resolve(false),8000).unref()});
    child.stdin.write(JSON.stringify({kind:"search",text})+"\n");
    if(!await done){stop();return "没能验证输入，已停止；不会重试。";}
    return "已验证：鼠标点击了搜索框，键盘输入 "+text+"。旁边的 Notes 保持空白。";
  }catch{stop();return "未能完成并验证本次操作，已停止；不会重试。";}
});
app.whenReady().then(()=>{
  win=new BrowserWindow({width:800,height:680,title:"Duya Live · 桌面操作验收",webPreferences:{preload:join(__dirname,"preload.cjs"),sandbox:true,contextIsolation:true,nodeIntegration:false}});
  win.on("close",stop);
  win.webContents.setWindowOpenHandler(()=>({action:"deny"}));
  win.webContents.on("will-navigate",e=>e.preventDefault());
  win.webContents.on("render-process-gone",stop);
  win.loadFile(join(__dirname,"index.html"));
});
