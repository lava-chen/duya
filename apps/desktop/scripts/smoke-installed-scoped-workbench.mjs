// Real installed Windows Electron scoped workbench, independent candidate SDK
// consumer, simulated native consent dialogs and controlled direct provider.
// Never a commercial signature, public release, or external API claim.
import assert from "node:assert/strict";
import {mkdtemp,rm,lstat} from "node:fs/promises";
import path from "node:path";
import {createServer} from "node:http";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {setTimeout as delay} from "node:timers/promises";
import { _electron, expect } from "@playwright/test";
import {finishReleaseSmoke} from "./release-smoke-teardown.mjs";
assert.equal(process.platform,"win32");
assert.equal(process.env.RUNNER_ENVIRONMENT,"github-hosted");assert.equal(process.env.GITHUB_ACTIONS,"true");
assert.ok(process.env.DUYA_TEST_OWNER_SIGNED_PIN);assert.ok(process.env.DUYA_TEST_SCOPED_CONSUMER);
const productShape=process.env.DUYA_TEST_PRODUCT_SHAPE==="1";
const productState=path.join(process.env.LOCALAPPDATA,"Duya-Scoped-Kernel");
if(productShape)await assert.rejects(lstat(productState),{code:"ENOENT"});
const consumer=process.env.DUYA_TEST_SCOPED_CONSUMER;
const root=await mkdtemp(path.join(process.env.LOCALAPPDATA,"duya-scoped-workbench-"));
let app,window,failure,requests=0;
let providerError;
const server=createServer((req,res)=>{
  let body="";req.setEncoding("utf8");req.on("data",chunk=>{body+=chunk;});
  req.on("end",()=>{
    try{
      assert.equal(req.method,"POST");assert.equal(req.url,"/v1/chat/completions");
      assert.equal(req.headers.authorization,"Bearer fixture-token");
      const input=JSON.parse(body);assert.equal(input.model,"fixture-model");assert.equal(input.stream,true);
      requests++;
      const frames=`data: ${JSON.stringify({choices:[{index:0,delta:{content:"verified scoped model receipt"},finish_reason:null}]})}\n\ndata: ${JSON.stringify({choices:[{index:0,delta:{},finish_reason:"stop"}],usage:{prompt_tokens:3,completion_tokens:1}})}\n\ndata: [DONE]\n\n`;
      res.writeHead(200,{"Content-Type":"text/event-stream","Content-Length":Buffer.byteLength(frames),Connection:"close"});res.end(frames);
    }catch(err){providerError=err;res.writeHead(500);res.end();}
  });
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const endpoint=`http://127.0.0.1:${server.address().port}/v1`;
async function open(){
  const env={...process.env};delete env.DUYA_KERNEL_BIN;delete env.DUYA_KERNEL_WS_URL;
  if(productShape)delete env.DUYA_TEST_OWNER_SIGNED_PIN; // compile-time pin only, fixture env not available to Main
  app=await _electron.launch({executablePath:path.resolve(process.argv[2]),args:[`--user-data-dir=${path.join(root,"profile")}`,"--lang=en-US"],env,timeout:30000});
  window=await app.firstWindow();
  await expect(window.locator("[data-duya-shell]")).toHaveAttribute("data-active-plugin","windows-scoped-harness",{timeout:30000});
  await expect(window.getByTestId("win-install")).toBeEnabled({timeout:45000});
}
async function close(){
  await finishReleaseSmoke({app,removeProfile:async()=>{},timeoutMs:28000});app=undefined;window=undefined;
}
const runFile=promisify(execFile);
async function processSnapshot(){
  const script=`$ErrorActionPreference='Stop'; $rows=@(Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{pid=[int]$_.ProcessId;parent=[int]$_.ParentProcessId;name=$_.Name;created=$(if($_.CreationDate){$_.CreationDate.ToUniversalTime().Ticks.ToString()}else{''})} }); ConvertTo-Json -InputObject $rows -Compress`;
  const {stdout}=await runFile("pwsh",["-NoProfile","-NonInteractive","-Command",script],{timeout:10000,maxBuffer:4*1024*1024,windowsHide:true});
  const records=JSON.parse(stdout);assert(Array.isArray(records));return records;
}
function exactTree(rows,pid){
  const root=rows.find(row=>row.pid===pid&&/^\d+$/.test(row.created));assert(root,"captured exact fixture Main creation time");
  const tree=new Map([[pid,root]]);let previous=0;
  while(previous!==tree.size){previous=tree.size;for(const row of rows){const parent=tree.get(row.parent);if(parent&&/^\d+$/.test(row.created)&&BigInt(row.created)>=BigInt(parent.created)&&!tree.has(row.pid))tree.set(row.pid,row);}}
  return [...tree.values()].filter(row=>row.pid!==pid);
}
async function exactAlive(captured){const now=await processSnapshot();return captured.filter(old=>now.some(row=>row.pid===old.pid&&row.created===old.created&&row.name===old.name));}
async function waitExactGone(captured,limit=25000){
  const deadline=Date.now()+limit;let alive=[];
  do{alive=await exactAlive(captured);if(!alive.length)return [];await delay(300);}while(Date.now()<deadline);
  return alive;
}
async function stopExactWindowsProcess(row){
  assert.ok(Number.isInteger(row.pid));assert.match(row.created,/^\d+$/);assert.equal(row.name.toLowerCase(),"duya.exe");
  const script=`$p=Get-CimInstance Win32_Process -Filter 'ProcessId=${row.pid}'; if($p -and $p.Name -ieq 'DUYA.exe' -and $p.CreationDate.ToUniversalTime().Ticks.ToString() -ceq '${row.created}') { Stop-Process -Id ${row.pid} -Force -ErrorAction Stop } else { throw 'exact test process identity changed' }`;
  await runFile("pwsh",["-NoProfile","-NonInteractive","-Command",script],{timeout:10000,windowsHide:true});
}
async function crashElectron(wholeTree){
  // Playwright's launch ChildProcess can be a wrapper. Obtain the actual
  // Electron Main PID from the authenticated Main debugger connection and
  // verify it is the installed image inside this exact fixture process tree.
  const launcher=app.process();assert.ok(Number.isInteger(launcher.pid));
  const mainIdentity=await app.evaluate(()=>({pid:process.pid,image:process.execPath}));
  assert.equal(path.resolve(mainIdentity.image).toLowerCase(),path.resolve(process.argv[2]).toLowerCase());
  const snapshot=await processSnapshot();const launched=snapshot.find(row=>row.pid===launcher.pid&&row.created);
  assert(launched,"exact fixture launcher not observed");
  const launchedTree=exactTree(snapshot,launcher.pid);
  const main=mainIdentity.pid===launched.pid?launched:launchedTree.find(row=>row.pid===mainIdentity.pid);
  assert(main,"actual Electron Main is not in exact fixture launch tree");assert.equal(main.name.toLowerCase(),"duya.exe");
  const mainTree=exactTree(snapshot,main.pid);
  const native=mainTree.filter(row=>row.name.toLowerCase()!=="duya.exe");
  assert(native.some(row=>row.name.toLowerCase()==="duya-kerneld.exe"&&row.parent===main.pid),"actual Main's native relay not observed before crash");
  const captured=[launched,...launchedTree];
  console.log(`Crash diagnostic: exact launcher=${launched.pid}; actual Electron Main=${main.pid}; direct native relay(s)=${native.filter(row=>row.parent===main.pid).map(row=>row.pid).join(',')}; wholeTree=${wholeTree}`);
  let taskkillError;
  if(wholeTree){try{await runFile("taskkill.exe",["/PID",String(launched.pid),"/T","/F"],{timeout:15000,windowsHide:true});}catch(error){taskkillError=error;}}
  else await stopExactWindowsProcess(main);
  app=undefined;window=undefined;
  assert.deepEqual(await waitExactGone([main]),[],"actual Electron Main remained alive; cannot infer creator loss");
  assert.deepEqual(await waitExactGone(native),[],"native owner/provider/actor descendants remained after verified Electron Main exit");
  if(wholeTree){assert.deepEqual(await waitExactGone(captured),[],"whole app tree still active");if(taskkillError)console.log("taskkill returned an error but all exact captured processes exited:",taskkillError.code);console.log("PASS: exact isolated app process tree force-close");}
  else{
    // Chromium's orphan GPU/renderer or launcher helpers are not Duya
    // native owners. Do not hide native leaks; clean only these exact
    // captured helper identities in the disposable test.
    const leftovers=await exactAlive(captured);
    for(const row of leftovers)await stopExactWindowsProcess(row);
    assert.deepEqual(await waitExactGone(captured),[]);
    console.log(`PASS: native owner descendants independently exited on verified Main-only loss; ${leftovers.length} captured Chromium helper(s) cleaned by disposable test, no Main-only GUI restart claim`);
  }
}
async function setDialog(folder,response){
  // Simulate OS dialog user actions in the actual packaged Main. The UI
  // cannot supply an artifact path or grant; the real native review is used.
  await app.evaluate(({dialog},{folder,response})=>{
    globalThis.__duyaScopedDialogHistory??=[];
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});
    dialog.showMessageBox=async(_owner,options)=>{
      globalThis.__duyaScopedDialogHistory.push({title:options.title,message:options.message,detail:options.detail});
      return {response,checkboxChecked:false};
    };
  },{folder,response});
}
async function install(example,consent=true){
  await setDialog(path.join(consumer,`artifact-${example}`),consent?1:0);
  await window.getByTestId("win-install").click();
  await expect(window.getByTestId("win-install")).toBeEnabled({timeout:65000});
  if(consent)await expect(window.getByTestId(`win-artifact-example.scoped-${example}`)).toContainText("Enabled");
  else await expect(window.getByTestId(`win-artifact-example.scoped-${example}`)).toHaveCount(0);
  const history=await app.evaluate(()=>globalThis.__duyaScopedDialogHistory);
  assert(history.at(-1).detail.includes("Digest: sha256-"));
  assert(history.at(-1).detail.includes("LPAC + registryRead"));
}
async function send(text,result){
  await expect(window.getByTestId("win-message")).toBeEnabled({timeout:65000});
  await window.getByTestId("win-message").fill(text);await window.getByTestId("win-send").click();
  await expect(window.getByTestId("win-journal")).toContainText(result,{timeout:70000});
}
try{
  await open();
  if(productShape)assert.equal((await lstat(productState)).isDirectory(),true);
  await install("echo",false);await install("echo",true);
  await window.getByTestId("win-create").click();
  await send("first independent turn","echo 1: first independent turn");
  await expect(window.getByTestId("win-actor-status")).toContainText("PARKED",{timeout:30000});
  await expect(window.getByTestId("win-actor-status")).toContainText("checkpoint 2"); // commit + park transaction
  await close();await open();
  await expect(window.getByTestId("win-artifact-example.scoped-echo")).toContainText("Enabled");
  await window.getByTestId("win-session").filter({hasText:"scoped-echo"}).click();
  await expect(window.getByTestId("win-journal")).toContainText("echo 1: first independent turn");
  await expect(window.getByTestId("win-resume")).toBeEnabled();await window.getByTestId("win-resume").click();
  await send("second independent turn","echo 2: second independent turn");
  await expect(window.getByTestId("win-actor-status")).toContainText("PARKED",{timeout:30000});
  await expect(window.getByTestId("win-actor-status")).toContainText("checkpoint 4");
  await expect(window.getByTestId("win-journal").locator("article").filter({hasText:"echo 1: first independent turn"})).toHaveCount(1);
  await expect(window.getByTestId("win-journal").locator("article").filter({hasText:"echo 2: second independent turn"})).toHaveCount(1);
  // Configure the exact direct profile through the real packaged UI. Test
  // token goes to the native private owner store, never the restricted actor.
  await setDialog(path.join(consumer,"artifact-model"),1);
  await window.getByRole("button",{name:"Configure model",exact:true}).click();
  await window.getByLabel("Base URL").fill(endpoint);
  await window.getByLabel("Model ID").fill("fixture-model");
  await window.getByLabel("API key").fill("fixture-token");
  await window.getByRole("button",{name:"Save model",exact:true}).click();
  await expect(window.getByText("fixture-model",{exact:true})).toBeVisible({timeout:65000});
  assert.equal(requests,0,"configuring a profile may not make a provider request");
  await install("model",true);
  await window.getByTestId("win-artifact-example.scoped-model").click();
  await window.getByLabel("Session model").selectOption("/models/default");
  await setDialog(path.join(consumer,"artifact-model"),0);
  await window.getByTestId("win-create").click();
  await expect(window.getByTestId("win-create")).toBeEnabled({timeout:65000});
  await expect(window.getByTestId("win-session").filter({hasText:"scoped-model"})).toHaveCount(0);
  await setDialog(path.join(consumer,"artifact-model"),1);
  await window.getByTestId("win-create").click();
  await send("fixture model request","verified scoped model receipt");
  await expect(window.getByTestId("win-actor-status")).toContainText("PARKED",{timeout:30000});
  if(providerError)throw providerError;assert.equal(requests,1);
  const history=await app.evaluate(()=>globalThis.__duyaScopedDialogHistory);
  assert(history.some(item=>item.title==="Allow model access?"&&item.message.includes("fixture-model")&&item.detail.includes(endpoint)));
  // Disable exact receipt and retain old history across a second restart.
  await setDialog(path.join(consumer,"artifact-echo"),1);
  const echoCard=window.getByTestId("win-artifact-example.scoped-echo").locator("..");
  await echoCard.getByRole("button",{name:"Disable",exact:true}).click();
  await expect(window.getByTestId("win-artifact-example.scoped-echo")).toContainText("Disabled",{timeout:30000});
  await crashElectron(true);await open();
  // A killed owner may still be releasing its exclusive state handle; retry
  // only a bounded explicit refresh, never a second session or provider call.
  await expect.poll(async()=>{
    if(await window.getByTestId("win-artifact-example.scoped-echo").count())return true;
    const refresh=window.getByRole("button",{name:"Refresh",exact:true});if(await refresh.isEnabled())await refresh.click();return false;
  },{timeout:30000}).toBe(true);
  await expect(window.getByTestId("win-artifact-example.scoped-echo")).toContainText("Disabled");
  await window.getByTestId("win-session").filter({hasText:"scoped-echo"}).click();
  await expect(window.getByTestId("win-journal")).toContainText("echo 2: second independent turn");
  await window.getByTestId("win-artifact-example.scoped-echo").click();
  await expect(window.getByTestId("win-create")).toBeDisabled();
  assert.equal(requests,1,"reopen may not replay completed model effects");
  await crashElectron(false);
  console.log("PASS: actual installed scoped UI, native review cancel/approval, independent candidate SDK consumer, LPAC parked checkpoint/restart/resume, controlled direct model separate approval, disable, forced Electron exit and persisted history without replay.");
}catch(error){failure=error;}
try{await finishReleaseSmoke({app,removeProfile:()=>rm(root,{recursive:true,force:true,maxRetries:30,retryDelay:100}),timeoutMs:28000});}
catch(error){if(failure)failure=new AggregateError([failure,error]);else failure=error;}
server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
if(failure)throw failure;
