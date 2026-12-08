import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {access,chmod,mkdir,mkdtemp,readFile,rm,stat,symlink,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import {connectClient} from "../../sdk/typescript/packages/client-sdk/index.mjs";

const root=await mkdtemp(join(tmpdir(),"duya-versioned-edit-"));
const work=join(root,"workspace"),socket=join(root,"kernel.sock"),failure=join(root,"error");
let daemon,exited,client,stderr="";
const file=name=>join(work,name);
async function until(label,read){
  for(let i=0;i<600;i++){
    const err=await readFile(failure,"utf8").catch(()=>null);
    if(err) throw new Error(err);
    const result=await read();
    if(result) return result;
    await delay(25);
  }
  throw new Error(`Timed out: ${label}\n${stderr}`);
}
async function launchKernel(){
  daemon=spawn(fileURLToPath(new URL("../../kernel/target/debug/duya-kerneld",import.meta.url)),[
    "serve","--data-dir",join(root,"data"),"--socket",socket,
  ],{stdio:["ignore","ignore","pipe"]});
  exited=new Promise(resolve=>daemon.once("exit",resolve));
  daemon.stderr.setEncoding("utf8").on("data",chunk=>{stderr+=chunk;});
  client=await until("daemon",()=>connectClient(socket).catch(()=>null));
}
async function start(mode){
  const {actor_id}=await client.actors.spawn({
    harness_spec:{type:"template",name:"versioned-edit"},idempotency_key:mode,
    mounts:[{virtual_path:"/workspace",host_path:work,mode:"read_write"}],
    grants:[
      {resource_pattern:"/fs",actions:["read"],policy:"allow",constraints:{path_prefixes:["/workspace"]}},
      {resource_pattern:"/fs",actions:["write"],policy:mode==="normal"?"allow":"ask",constraints:{path_prefixes:["/workspace"]}},
    ],
    environment:{environment:{kind:"local",id:"local:default"},workspace:{roots:[{path:work,mode:"read_write"}],cwd:work,alias:"/workspace"},profile:"workspace"},
  });
  await client.channels.send({actor_id,payload:{mode},priority:"normal",idempotency_key:"start"});
  return actor_id;
}
const result=id=>until("edit result",async()=>(await client.actors.entries({actor_id:id})).entries.find(e=>e.kind==="edit.result"));
try{
  await mkdir(work);
  await writeFile(file("script.txt"),"\uFEFFfirst\r\nold1\nuntouched\r\nold2\n");
  await chmod(file("script.txt"),0o751);
  for(const name of ["between","approve","deny","stale","write-existing","write-stale"]) await writeFile(file(name+".txt"),"old\n");
  await writeFile(file("coordinator.txt"),"hello\n");
  await writeFile(file("duplicate.txt"),"old\nold\n");
  await writeFile(file("binary.txt"),Buffer.from([0,255,1,2]));
  await writeFile(file("large.txt"),"ab".repeat(600_000));
  await symlink("coordinator.txt",file("linked.txt"));
  await launchKernel();
  const fixture=fileURLToPath(new URL("./fixtures/versioned-edit.mjs",import.meta.url));
  await client.harnesses.register("versioned-edit",{type:"command",program:process.execPath,args:[fixture,failure,work],cwd:null,env:{}});
  assert.deepEqual((await result(await start("normal"))).data,{mode:"normal",passed:true});
  assert.equal(await readFile(file("script.txt"),"utf8"),"\uFEFFFIRST\r\nnew1\nuntouched\r\nnew2\n");
  assert.equal((await stat(file("script.txt"))).mode&0o777,0o751);
  assert.equal(await readFile(file("coordinator.txt"),"utf8"),"coordinator rewrite\n");
  assert.equal(await readFile(file("between.txt"),"utf8"),"user kept this\n");
  assert.deepEqual(await readFile(file("binary.txt")),Buffer.from([0,255,1,2]));
  assert.equal(await readFile(file("duplicate.txt"),"utf8"),"old\nold\n");
  assert.equal(await readFile(file("new/created.txt"),"utf8"),"");
  await assert.rejects(access(file("new/wrong.txt")),{code:"ENOENT"});
  assert.equal(await readFile(file("write-existing.txt"),"utf8"),"new contents\n");
  console.log("[PASS] Coding + Coordinator Write creation, replace CAS, duplicate/stale/binary/missing rejection, stable Coordinator replay");
  console.log("[PASS] Coding + Coordinator Read → Edit, atomic batch, mixed newlines/BOM/mode preserved; stale/binary/ambiguous/oversize/symlink cases");

  for(const mode of ["approve","deny","stale","write-stale","write-create-race"]){
    const actorId=await start(mode);
    const trap=await until("approval",async()=>(await client.traps.list(actorId,"OPEN")).traps[0]);
    if(mode==="write-create-race") await assert.rejects(access(file(mode+".txt")),{code:"ENOENT"});
    else assert.equal(await readFile(file(mode+".txt"),"utf8"),"old\n");
    if(["write-stale","write-create-race"].includes(mode)){
      await until("durable write approval wait",async()=>(await client.actors.entries({actor_id:actorId})).entries.find(e=>e.kind==="edit.ready"));
      await writeFile(file(mode+".txt"),"user edit\n");
    }
    if(mode==="stale"){
      await until("durable edit approval wait",async()=>(await client.actors.entries({actor_id:actorId})).entries.find(e=>e.kind==="edit.ready"));
      await writeFile(file("stale.txt"),"user edit\n");
      client.close();
      daemon.kill("SIGKILL");
      await exited;
      await launchKernel();
      // Harness registrations are runtime-local, unlike the pending approval.
      await client.harnesses.register("versioned-edit",{type:"command",program:process.execPath,args:[fixture,failure,work],cwd:null,env:{}});
      const reopened=await until("restored approval",async()=>(await client.traps.list(actorId,"OPEN")).traps[0]);
      assert.equal(reopened.trap_id,trap.trap_id);
    }
    await (mode==="deny"?client.traps.deny(trap.trap_id):client.traps.approve(trap.trap_id));
    const out=(await result(actorId)).data;
    assert.deepEqual(out,mode==="approve"?{mode,applied:true}:{mode,rejected:true});
    assert.equal(await readFile(file(mode+".txt"),"utf8"),mode==="approve"?"after\n":["stale","write-stale","write-create-race"].includes(mode)?"user edit\n":"old\n");
  }
  console.log("[PASS] waiting Write cannot replace a file created/changed during approval");
  console.log("[PASS] true approval + replay, deny, and approved stale write rejected after Kernel restart without overwriting user's edit");
}finally{
  client?.close();
  daemon?.kill();
  await exited;
  await rm(root,{recursive:true,force:true});
}
