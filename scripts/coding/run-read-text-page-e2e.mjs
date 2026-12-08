import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connectClient } from "../../sdk/typescript/packages/client-sdk/index.mjs";

const root=await mkdtemp(join(tmpdir(),"duya-read-page-"));
const workspace=join(root,"work");
const socket=join(root,"kernel.sock");
const fixtureError=join(root,"fixture-error.txt");
const fixture=fileURLToPath(new URL("./fixtures/read-text-page.mjs",import.meta.url));
let daemon, exited, client, stderr="";
async function until(label, read) {
  for(let i=0;i<400;i++){
    const failure=await readFile(fixtureError,"utf8").catch(()=>null);
    if(failure) throw new Error(failure);
    const value=await read();
    if(value) return value;
    await delay(25);
  }
  throw new Error(`Timed out: ${label}\n${await readFile(fixtureError,"utf8").catch(()=>"") }\n${stderr}`);
}
try {
  await mkdir(workspace);
  const makeLine=i=>`LINE_${String(i).padStart(4,"0")}`.padEnd(63,"x")+"\n";
  const large=Array.from({length:7000},(_,i)=>makeLine(i+1)).join("");
  assert.equal(Buffer.byteLength(large),448_000);
  await Promise.all([
    writeFile(join(workspace,"large.txt"),large),
    writeFile(join(workspace,"long.txt"),"1234567界"+"a".repeat(90_000)+"\nlast\n"),
    writeFile(join(workspace,"binary.bin"),Buffer.from([0x89,0x50,0x4E,0x47,0,255,0])),
    writeFile(join(workspace,"mutable.txt"),"one line of mutable text\n".repeat(40)),
    writeFile(join(workspace,"blocked.txt"),"must not read"),
    writeFile(join(root,"outside.txt"),"must not read"),
  ]);
  const many=join(workspace,"many");
  await mkdir(many);
  await Promise.all(Array.from({length:514},(_,i)=>writeFile(join(many,`entry-${String(i).padStart(3,"0")}.txt`),i===513?"LATE_DIRECTORY_MATCH\n":"ordinary\n")));
  const mutating=join(workspace,"mutating");
  await mkdir(mutating);
  await Promise.all(Array.from({length:513},(_,i)=>writeFile(join(mutating,`m-${String(i).padStart(3,"0")}.txt`),"ordinary")));
  const bytesDir=join(workspace,"bytes-path");
  await mkdir(bytesDir);
  await writeFile(Buffer.concat([Buffer.from(bytesDir+"/"),Buffer.from([0xff]),Buffer.from(".bin")]),"non-Unicode filename");
  const deepGlob=join(workspace,"src",...Array(19).fill("nested"));
  await mkdir(deepGlob,{recursive:true});
  await writeFile(join(workspace,"src","direct.ts"),"direct");
  await writeFile(join(deepGlob,"deep.ts"),"nested");
  await mkdir(join(workspace,"unrelated"));
  await writeFile(join(workspace,"unrelated","outside.ts"),"not in src");
  await symlink(join(workspace,"unrelated"),join(workspace,"src","link"),"dir");
  await writeFile(join(workspace,"early-hit.txt"),"FIRST_HIT_MARKER\n"+"tail content\n".repeat(24000));
  const fuzzyDir=join(workspace,"fuzzy-path");
  await mkdir(fuzzyDir);
  await Promise.all(Array.from({length:514},(_,i)=>writeFile(join(fuzzyDir,i===513?"needle":"a-needle-"+String(i).padStart(3,"0")+".txt"),"fixture")));
  const grepLarge=join(workspace,"grep-large.txt");
  await writeFile(grepLarge,"a".repeat(79).concat("\n").repeat(4200)+"界".repeat(400)+"TAIL_GREP_MARKER\n");
  const rgStart=performance.now();
  const rg=spawnSync("rg",["--no-config","-n","-F","TAIL_GREP_MARKER",grepLarge],{encoding:"utf8"});
  if (rg.status===0) {
    assert.match(rg.stdout,/^4201:/);
    console.log(`[INFO] ripgrep same-file baseline: ${(performance.now()-rgStart).toFixed(1)} ms (local process startup included; not a runtime benchmark)`);
  }
  await symlink(join(root,"outside.txt"),join(workspace,"outbound-link"));
  daemon=spawn(fileURLToPath(new URL("../../kernel/target/debug/duya-kerneld",import.meta.url)),[
    "serve","--data-dir",join(root,"data"),"--socket",socket,
  ],{stdio:["ignore","ignore","pipe"]});
  exited=new Promise(resolve=>daemon.once("exit",resolve));
  daemon.stderr.setEncoding("utf8").on("data",chunk=>{stderr+=chunk;});
  client=await until("daemon",()=>connectClient(socket).catch(()=>null));
  await client.harnesses.register("read-text-page",{type:"command",program:process.execPath,args:[fixture,mutating,fixtureError],cwd:null,env:{}});
  const {actor_id}=await client.actors.spawn({
    harness_spec:{type:"template",name:"read-text-page"},
    idempotency_key:"read-page",mounts:[{virtual_path:"/workspace",host_path:workspace,mode:"read_only"}],
    grants:[
      {resource_pattern:"/fs",actions:["read","readdir"],policy:"allow",constraints:{path_prefixes:["/workspace"]}},
    ],
    environment:{
      environment:{kind:"local",id:"local:default"},
      workspace:{roots:[{path:workspace,mode:"read_only"}],cwd:workspace,alias:"/workspace"},
      profile:"workspace",overrides:{deny_read:["**/blocked.txt"]},
    },
  });
  const send=(id)=>client.channels.send({actor_id,payload:{kind:id},priority:"normal",idempotency_key:id});
  const entry=kind=>until(kind,async()=>(await client.actors.entries({actor_id})).entries.find(e=>e.kind===kind));
  await send("start");
  const {data}=await entry("read.page");
  process.stdout.write(`[PASS] true deep line range and cursor, UTF-8/long line, binary and denied paths (Coding + Coordinator)\n`);
  process.stdout.write(`[INFO] initial seek: ${data.seekBytes} bytes / ${data.seekMs.toFixed(1)} ms; cursor page: ${data.cursorBytes} bytes / ${data.cursorMs.toFixed(1)} ms\n`);
  process.stdout.write(`[PASS] shared Grep: deep match + centered excerpt, directory page 2, regex, denied file/mount and binary. Same-file Kernel paging: ${data.grepCalls} calls / ${data.grepMs.toFixed(1)} ms / ${data.grepBytes} bytes scanned.\n`);
  process.stdout.write(`[PASS] Glob only used readdir; directory page 2, anchored **, 19 nested directories, exact cap and denied mount. Anchored glob: ${data.globCalls} directory calls.\n`);
  process.stdout.write("[PASS] directory version conflict: both searches report partial, no stale page; legacy cursor unchanged; invalid-byte names and cancellation covered\n");
  const m=data.dirMeasure;
  process.stdout.write(`[INFO] same 514 names: legacy ${m.legacyCalls} calls / ${m.legacyMs.toFixed(1)} ms; versioned names-only ${m.scanCalls} calls / ${m.scanMs.toFixed(1)} ms\n`);
  const search=data.modeMeasure;
  process.stdout.write(`[PASS] fuzzy exact name wins on page 2; shared file-only mode returned one path and read ${search.fileBytes} bytes instead of ${search.lineBytes} bytes\n`);
  await writeFile(join(workspace,"mutable.txt"),"new version of the file\n".repeat(61));
  await send("resume");
  assert.deepEqual((await entry("read.version")).data,{passed:true});
  process.stdout.write("[PASS] file mutation rejects the old cursor instead of splicing versions\n");
} finally {
  client?.close();
  daemon?.kill();
  await exited;
  await rm(root,{recursive:true,force:true});
}
