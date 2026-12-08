import assert from "node:assert/strict";
import {execFileSync,spawn} from "node:child_process";
import {createHash} from "node:crypto";
import {lstat,mkdir,mkdtemp,readFile,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname,join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import {connectClient} from "../../sdk/typescript/packages/client-sdk/index.mjs";
import {CASES} from "./fixtures/grep-filter-tasks.mjs";

const repo=fileURLToPath(new URL("../../",import.meta.url));
const root=await mkdtemp(join(tmpdir(),"duya-grep-filter-"));
const workspace=join(root,"repo"), socket=join(root,"kernel.sock"), failure=join(root,"fixture-error");
const git=(...args)=>execFileSync("git",["-C",repo,...args],{encoding:"utf8"});
const sha=createHash("sha256");
let daemon,exitPromise,client,stderr="";
async function until(label, fn) {
  for(let i=0;i<2400;i++){
    const fixtureError=await readFile(failure,"utf8").catch(()=>null);
    if(fixtureError) throw new Error(fixtureError);
    const r=await fn();
    if(r) return r;
    await delay(25);
  }
  throw new Error(`Timed out: ${label}\n${stderr}`);
}
const median=values=>[...values].sort((a,b)=>a-b)[Math.floor(values.length/2)];
try {
  const tracked=[...new Set(git("ls-files","-z","--","agents/coding","agents/coordinator","docs","kernel/crates/kernel-drivers").split("\0").filter(Boolean))].sort();
  let files=0;
  for(const file of tracked){
    const source=join(repo,file);
    if(!(await lstat(source).catch(()=>null))?.isFile()) continue;
    const data=await readFile(source);
    const target=join(workspace,file);
    await mkdir(dirname(target),{recursive:true});
    await writeFile(target,data);
    sha.update(file+"\0").update(createHash("sha256").update(data).digest("hex")+"\n");
    files++;
  }
  for(const task of CASES) assert.ok((await readFile(join(workspace,task.gold),"utf8")).includes(task.evidence),`Fixture needs updating: ${task.id}`);
  daemon=spawn(fileURLToPath(new URL("../../kernel/target/debug/duya-kerneld",import.meta.url)),[
    "serve","--data-dir",join(root,"data"),"--socket",socket,
  ],{stdio:["ignore","ignore","pipe"]});
  exitPromise=new Promise(resolve=>daemon.once("exit",resolve));
  daemon.stderr.setEncoding("utf8").on("data",chunk=>{stderr+=chunk;});
  client=await until("kernel",()=>connectClient(socket).catch(()=>null));
  const fixture=fileURLToPath(new URL("./fixtures/grep-filter-eval.mjs",import.meta.url));
  await client.harnesses.register("grep-filter-eval",{type:"command",program:process.execPath,args:[fixture,failure],cwd:null,env:{}});
  const {actor_id}=await client.actors.spawn({
    harness_spec:{type:"template",name:"grep-filter-eval"},idempotency_key:"grep-filter-eval",
    mounts:[{virtual_path:"/workspace",host_path:workspace,mode:"read_only"}],
    grants:[{resource_pattern:"/fs",actions:["read","readdir"],policy:"allow",constraints:{path_prefixes:["/workspace"]}}],
    environment:{environment:{kind:"local",id:"local:default"},workspace:{roots:[{path:workspace,mode:"read_only"}],cwd:workspace,alias:"/workspace"},profile:"workspace"},
  });
  await client.channels.send({actor_id,payload:{kind:"start"},priority:"normal",idempotency_key:"start"});
  const receipt=await until("eval result",async()=>(await client.actors.entries({actor_id})).entries.find(e=>e.kind==="grep.filter.eval"));
  const {results:data,diagnostic}=receipt.data;
  const summary=CASES.map(task=>{
    const summarize=arm=>{
      const rows=data.filter(x=>x.id===task.id&&x.arm===arm);
      assert.equal(rows.length,3);
      return {
        verifiedAt5:rows.filter(x=>x.goldRank!==null).length,
        ranks:rows.map(x=>x.goldRank),readCalls:median(rows.map(x=>x.reads)),dirPages:median(rows.map(x=>x.dirPages)),
        scanBytes:median(rows.map(x=>x.scanBytes)),resultBytes:median(rows.map(x=>x.resultBytes)),
        elapsedMs:Number(median(rows.map(x=>x.elapsedMs)).toFixed(1)),
      };
    };
    return {id:task.id,baseline:summarize("baseline"),filtered:summarize("filtered")};
  });
  const report={trackedSnapshot:{commit:git("rev-parse","HEAD").trim(),sha256:sha.digest("hex"),files,workingTreeContents:true},cases:CASES,summary,results:data,diagnostic};
  if(process.argv[2]) await writeFile(process.argv[2],JSON.stringify(report,null,2)+"\n");
  console.log("Duya read-only Grep comparison; 3 runs per arm, median costs, independently verified evidence.");
  for(const s of summary) console.log(JSON.stringify(s));
  console.log("Post-hoc files mode + Read:",JSON.stringify(diagnostic));

} finally {
  client?.close();
  daemon?.kill();
  await exitPromise;
  await rm(root,{recursive:true,force:true});
}
