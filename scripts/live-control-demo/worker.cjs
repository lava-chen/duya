"use strict";
const {spawn,execFileSync,execFile} = require("node:child_process");
const {readFileSync} = require("node:fs");
const {promisify} = require("node:util");
const {setTimeout:delay} = require("node:timers/promises");
const exec = promisify(execFile);
const [electron, dir] = process.argv.slice(2);
const display=process.env.DISPLAY, auth=process.env.XAUTHORITY;
const parent=Number(process.ppid);
const pid=execFileSync("/usr/bin/pgrep",["-P",String(parent),"-x","Xvfb"],{encoding:"utf8"}).trim();
function checkDisplay() {
  if(!/^:\d+$/.test(display)||auth!==dir+"/server.xauth"||!/^\d+$/.test(pid)) throw Error("Not an isolated display");
  const proc="/proc/"+pid;
  if(require("node:fs").readlinkSync(proc+"/exe")!=="/usr/bin/Xvfb") throw Error("Not Xvfb");
  const args=readFileSync(proc+"/cmdline","utf8").split("\0");
  if(args[1]!==display||args[args.indexOf("-auth")+1]!==auth||args[args.indexOf("-nolisten")+1]!=="tcp") throw Error("Unexpected display identity");
}
const run=(bin,args,signal)=>{checkDisplay();return exec(bin,args,{env:{DISPLAY:display,XAUTHORITY:auth,PATH:"/usr/bin"},signal,timeout:5000,maxBuffer:1024*1024});};
const send=(x)=>process.stdout.write(JSON.stringify(x)+"\n");
let child, stop=false;
process.on("SIGTERM",()=>{child?.kill("SIGTERM");process.exit(0)});
(async()=>{
  checkDisplay();
  child=spawn(electron,["--ozone-platform=x11","--user-data-dir="+dir+"/profile",__dirname+"/fixture.cjs"],{env:{...process.env,WAYLAND_DISPLAY:undefined,ELECTRON_RUN_AS_NODE:undefined,DUYA_FIXTURE_RECEIPT:dir+"/receipt.json"},stdio:"ignore"});
  child.once("exit",()=>process.exit(0));
  const window=(await run("/usr/bin/xdotool",["search","--sync","--onlyvisible","--name","^Duya QA isolated fixture$"])).stdout.trim();
  if(!/^\d+$/.test(window)) throw Error("No unique fixture window");
  await run("/usr/bin/xdotool",["windowfocus","--sync",window]);
  const capture=async()=>{
    checkDisplay();
    const {stdout}=await exec("/usr/bin/import",["-window",window,"-quality","82","jpeg:-"],{env:{DISPLAY:display,XAUTHORITY:auth,PATH:"/usr/bin"},encoding:"buffer",timeout:3500,maxBuffer:256*1024});
    return stdout.toString("base64");
  };
  send({preview:await capture()});
  const rl=require("node:readline").createInterface({input:process.stdin});
  for await(const line of rl) {
    const command=JSON.parse(line);
    if(command.kind!=="search"||!/^[-a-zA-Z0-9 _.]{1,40}$/.test(command.text)||stop) throw Error("Invalid input request");
    stop=true; // One shot, no implicit retries.
    if((await run("/usr/bin/xdotool",["getwindowfocus"])).stdout.trim()!==window) throw Error("Fixture lost focus");
    await run("/usr/bin/xdotool",["mousemove","--sync","158","198","click","1"]);
    await delay(120);
    const receipt=()=>JSON.parse(readFileSync(dir+"/receipt.json","utf8"));
    const before=receipt();
    if(before.focused!=="search"||!before.trusted.includes("search:pointerdown")||before.search!==""||before.notes!=="") throw Error("Focus verification failed");
    if((await run("/usr/bin/xdotool",["getwindowfocus"])).stdout.trim()!==window) throw Error("Fixture lost focus");
    await run("/usr/bin/xdotool",["type","--clearmodifiers","--",command.text]);
    await delay(180);
    const r=receipt();
    if(r.search!==command.text||r.focused!=="search"||r.notes!==""||!r.trusted.includes("search:keydown")||!r.trusted.includes("search:input")) throw Error("OS input not verified");
    send({preview:await capture(),verified:true});
  }
})().catch(()=>{send({error:true});child?.kill("SIGTERM");process.exitCode=1;process.stdin.destroy()});
