import { writeFileSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";
import { connectHarness } from "../../../sdk/typescript/packages/harness-sdk/index.mjs";
import { createGlobTool } from "../../../agents/coding/dist/engine/tools/glob.js";
import { createGrepTool } from "../../../agents/coding/dist/engine/tools/grep.js";
import { createReadTool } from "../../../agents/coding/dist/engine/tools/read.js";
import { actionsByName } from "../../../agents/coordinator/dist/engine/native-tools.js";

process.on("uncaughtExceptionMonitor",error=>{
  if(process.argv[3]) writeFileSync(process.argv[3],error.stack??String(error));
});
const kernel = await connectHarness();
const boot = await kernel.bootstrap();
const msg = await kernel.receive();
const tool = createReadTool();
const run = async (input, key) => tool.execute(input, {kernel, idempotencyKey:key});
const read = async (input, key) => {
  const reply = await run(input,key);
  assert.equal(reply.ok,true,reply.error);
  return reply.output;
};
const path = "/workspace/large.txt";
const pathOf = name=>"/workspace/"+name;
const finish = async (kind,data) => {
  const id=kind+"-"+kernel.actorId;
  await kernel.commit({expectedCheckpointSeq:boot.checkpoint?.cp_seq ?? 0,ackedSeqs:[msg.seq],
    terminal:true,headEntryId:id,appendEntries:[{entry_id:id,parent_id:null,kind,data}]});
};
const previous = boot.checkpoint?.control_state?.readCursor;
if (previous) {
  const result = await run({path:pathOf("mutable.txt"),cursor:previous},"mutated");
  assert.equal(result.ok,false);
  assert.match(result.error,/changed|version/i);
  await finish("read.version",{passed:true});
} else {
  const testStart = performance.now();
  const tail = await read({path,startLine:6000,endLine:6002},"deep");
  const seekMs = performance.now()-testStart;
  assert.equal(tail.startLine,6000);
  assert.equal(tail.endLine,6002);
  assert.match(tail.data,/LINE_6000/);
  assert.match(tail.data,/LINE_6002/);
  assert.equal(tail.eof,false);
  assert.equal(tail.totalLines,undefined);
  assert.ok(tail.scannedBytes < tail.totalBytes);
  assert.ok(tail.nextCursor);
  const cursorStart = performance.now();
  const more = await read({path,cursor:tail.nextCursor,maxBytes:300},"resume");
  const cursorMs = performance.now()-cursorStart;
  assert.equal(more.startLine,6003);
  assert.match(more.data,/LINE_6003/);
  assert.ok(more.scannedBytes < tail.scannedBytes / 20);
  assert.equal(more.version,tail.version);

  const last = await read({path,startLine:7000},"end");
  assert.equal(last.startLine,7000);
  assert.equal(last.eof,true);
  assert.equal(last.totalLines,7000);
  const past = await run({path,startLine:7001},"past");
  assert.equal(past.ok,false);

  const long = await read({path:pathOf("long.txt"),maxBytes:8},"long");
  assert.equal(long.startLine,1);
  assert.equal(long.partialLine,true);
  assert.equal(long.data,"1234567");
  assert.ok(long.nextCursor);
  const continuation = await read({path:pathOf("long.txt"),cursor:long.nextCursor,maxBytes:8},"long-cursor");
  assert.equal(continuation.startLine,1);
  assert.ok(continuation.data.startsWith("界"));
  assert.ok(!continuation.data.includes("�"));

  const byte=await read({path:pathOf("long.txt"),offset:7,maxBytes:7},"byte");
  assert.equal(byte.mode,"byte");
  assert.ok(byte.data.startsWith("界"));
  assert.equal(byte.startLine,undefined);
  assert.equal((await run({path:pathOf("long.txt"),offset:8},"mid-scalar")).ok,false);

  const binary=await read({path:pathOf("binary.bin")},"binary");
  assert.equal(binary.encoding,"binary");
  assert.equal(binary.data,"");
  assert.equal((await run({path:pathOf("blocked.txt")},"denied-file")).ok,false);
  assert.equal((await run({path:pathOf("outbound-link")},"denied-link")).ok,false);
  assert.equal((await run({path:"/unmounted/secret.txt"},"denied-mount")).ok,false);

  const result = await actionsByName.get("read_file").run({path,startLine:6000,endLine:6002},{conn:kernel});
  assert.equal(result.startLine,6000);
  assert.equal(result.data,tail.data);
  assert.equal(result.totalLines,undefined);

  const grep=createGrepTool();
  let grepCalls=0;
  const kernelCounted={invoke(...args) {grepCalls++;return kernel.invoke(...args);}};
  const grepInput={path:pathOf("grep-large.txt"),query:"TAIL_GREP_MARKER"};
  const grepStart=performance.now();
  const deepSearch=await grep.execute(grepInput,{kernel:kernelCounted,idempotencyKey:"grep-deep"});
  const grepMs=performance.now()-grepStart;
  assert.equal(deepSearch.ok,true,deepSearch.error);
  assert.equal(deepSearch.output.partial,false);
  assert.equal(deepSearch.output.matches[0].line,4201);
  assert.equal(deepSearch.output.matches[0].snippetTruncated,true);
  assert.match(deepSearch.output.matches[0].text,/TAIL_GREP_MARKER/);
  const secondPage=await grep.execute({path:pathOf("many"),query:"LATE_DIRECTORY_MATCH"},{kernel,idempotencyKey:"grep-second-dir-page"});
  assert.equal(secondPage.ok,true,secondPage.error);
  assert.equal(secondPage.output.partial,false);
  assert.equal(secondPage.output.matches[0].path,pathOf("many/entry-513.txt"));
  const otherHarness=await actionsByName.get("search_files").run(grepInput,{conn:kernel,key:"grep-coordinator"});
  assert.deepEqual(otherHarness,deepSearch.output);
  const regex=await grep.execute({...grepInput,query:"tail_grep_mark.{2}$",isRegex:true,caseSensitive:false},{kernel,idempotencyKey:"grep-regex"});
  assert.deepEqual(regex.output?.matches,deepSearch.output.matches,regex.error);
  for (const target of [pathOf("blocked.txt"),pathOf("outbound-link"),"/unmounted/secret.txt"]) {
    const result=await grep.execute({path:target,query:"must not read"},{kernel,idempotencyKey:"grep-deny:"+target});
    assert.equal(result.ok,false);
  }
  const bin=await grep.execute({path:pathOf("binary.bin"),query:"PNG"},{kernel,idempotencyKey:"grep-binary"});
  assert.deepEqual(bin.output?.matches,[]);
  assert.equal(bin.output?.binaryFiles,1);

  const glob=createGlobTool();
  const visited=[];
  const globKernel={invoke(resource,action,args,opts) {
    assert.equal(resource,"/fs");
    assert.equal(action,"readdir");
    visited.push({path:args.path,cursor:args.cursor});
    return kernel.invoke(resource,action,args,opts);
  }};
  const globResult=await glob.execute({pattern:"src/**/*.ts",maxResults:2},{kernel:globKernel,idempotencyKey:"glob-deep"});
  assert.equal(globResult.ok,true,globResult.error);
  assert.equal(globResult.output.partial,false);
  assert.deepEqual(globResult.output.matches,[pathOf("src/direct.ts"),pathOf("src/"+ "nested/".repeat(19)+"deep.ts")]);
  assert.ok(visited.every(v=>v.path==="/workspace"||v.path.startsWith("/workspace/src/")||v.path==="/workspace/src"));
  assert.equal(visited.some(v=>v.path.endsWith("/link")),false);
  const globCalls=visited.length;
  visited.length=0;
  const globPage=await glob.execute({path:pathOf("many"),pattern:"entry-513.txt",maxResults:1},{kernel:globKernel,idempotencyKey:"glob-page-two"});
  assert.equal(globPage.ok,true,globPage.error);
  assert.equal(globPage.output.partial,false);
  assert.deepEqual(globPage.output.matches,[pathOf("many/entry-513.txt")]);
  assert.match(visited[1]?.cursor,/^dir-v1:/);
  const globDenied=await glob.execute({path:"/unmounted",pattern:"*.ts"},{kernel:globKernel,idempotencyKey:"glob-deny"});
  assert.equal(globDenied.ok,false);
  const mutationPath=pathOf("mutating");
  const legacy=await kernel.invoke("/fs","readdir",{path:mutationPath,limit:2},{idempotencyKey:"legacy-dir"});
  assert.equal(legacy.output.next_cursor,"2");
  assert.equal(legacy.output.scan_version,undefined);
  assert.equal(legacy.output.entries[0].size,8);
  const injectChange=(operation)=>({async invoke(resource,action,args,opts) {
    const res=await kernel.invoke(resource,action,args,opts);
    if(action==="readdir" && args.path===mutationPath && !args.cursor){
      assert.ok(res.output.scan_version);
      assert.equal(res.output.entries[0].size,null);
      await operation();
    }
    return res;
  }});
  // Only the fixture injects a host-side mutation; production walk uses Kernel reads.
  const mutationDir=process.argv[2];
  assert.ok(mutationDir);
  const deleted=await glob.execute({pattern:"m-512.txt",path:mutationPath},{
    kernel:injectChange(()=>rm(join(mutationDir,"m-000.txt"))),idempotencyKey:"glob-directory-change"});
  assert.equal(deleted.ok,true,deleted.error);
  assert.equal(deleted.output.partial,true);
  assert.deepEqual(deleted.output.matches,[]);
  assert.deepEqual(deleted.output.reasons,["directory_changed"]);
  const stable=await glob.execute({pattern:"m-512.txt",path:mutationPath},{kernel,idempotencyKey:"glob-retry"});
  assert.equal(stable.output.partial,false);
  assert.deepEqual(stable.output.matches,[mutationPath+"/m-512.txt"]);
  await writeFile(join(mutationDir,"m-000.txt"),"ordinary");
  const grepChange=await grep.execute({query:"never-present",path:mutationPath},{
    kernel:injectChange(()=>rm(join(mutationDir,"m-000.txt"))),idempotencyKey:"grep-directory-change"});
  assert.equal(grepChange.ok,true,grepChange.error);
  assert.ok(grepChange.output.reasons.includes("directory_changed"));
  assert.ok(grepChange.output.reasons.includes("unreadable"));
  const bytesGlob=await glob.execute({pattern:"*",path:pathOf("bytes-path")},{kernel,idempotencyKey:"glob-nonUTF8"});
  assert.deepEqual(bytesGlob.output.reasons,["unrepresentable_names"]);
  const abort=new AbortController();
  const cancellingKernel={async invoke(...args) {
    const res=await kernel.invoke(...args);
    abort.abort(new Error("cancelled after page delivery"));
    return res;
  }};
  await assert.rejects(glob.execute({path:pathOf("many"),pattern:"*.txt"},{kernel:cancellingKernel,abortSignal:abort.signal,idempotencyKey:"glob-abort"}),/cancelled after page delivery/);
  const measureDir=async (scan)=>{
    const t=performance.now();
    let cursor,scanVersion, calls=0, bytes=0;
    const names=[];
    do {
      const res=await kernel.invoke("/fs","readdir",{
        path:pathOf("many"),limit:scan?512:256, ...(scan?{scan:true}:{}),
        ...(cursor?{cursor,...(scanVersion?{scan_version:scanVersion}:{})}:{}),
      },{idempotencyKey:`measure-dir-${scan}-${calls}`});
      calls++;
      bytes+=Buffer.byteLength(JSON.stringify(res.output));
      names.push(...res.output.entries.map(e=>e.name));
      cursor=res.output.next_cursor;
      scanVersion=res.output.scan_version;
    } while(cursor);
    return {ms:performance.now()-t,names,calls,bytes};
  };
  const legacyDir=await measureDir(false), versionedDir=await measureDir(true);
  assert.deepEqual(versionedDir.names,legacyDir.names);
  assert.equal(legacyDir.calls,3);
  assert.equal(versionedDir.calls,2);
  const dirMeasure={legacyMs:legacyDir.ms,scanMs:versionedDir.ms,legacyCalls:legacyDir.calls,scanCalls:versionedDir.calls};
  const fuzzy=await glob.execute({path:pathOf("fuzzy-path"),pattern:"needle",mode:"fuzzy",maxResults:1},{kernel,idempotencyKey:"glob-fuzzy-top"});
  assert.equal(fuzzy.ok,true,fuzzy.error);
  assert.equal(fuzzy.output.partial,true);
  assert.deepEqual(fuzzy.output.matches,[pathOf("fuzzy-path/needle")]);
  const early={path:pathOf("early-hit.txt"),query:"FIRST_HIT_MARKER"};
  const byLine=await grep.execute(early,{kernel,idempotencyKey:"grep-by-line"});
  const byFile=await grep.execute({...early,mode:"files"},{kernel,idempotencyKey:"grep-by-file"});
  assert.equal(byFile.ok,true,byFile.error);
  assert.equal(byLine.ok,true,byLine.error);
  assert.equal(byFile.output.partial,false);
  assert.deepEqual(byFile.output.matches,[{path:early.path}]);
  assert.ok(byFile.output.scannedBytes < byLine.output.scannedBytes / 10);
  const shared=await actionsByName.get("search_files").run({...early,mode:"files"},{conn:kernel,key:"grep-by-file-coordinator"});
  assert.deepEqual(shared,byFile.output);
  const modeMeasure={fileBytes:byFile.output.scannedBytes,lineBytes:byLine.output.scannedBytes};
  const filtered={path:"/workspace",query:"FIRST_HIT_MARKER",glob:"early-hit.txt",mode:"files"};
  const filteredGrep=await grep.execute(filtered,{kernel,idempotencyKey:"grep-filter-native"});
  assert.equal(filteredGrep.ok,true,filteredGrep.error);
  assert.deepEqual(filteredGrep.output.matches,[{path:early.path}]);
  assert.equal(filteredGrep.output.scannedFiles,1);
  const filteredShared=await actionsByName.get("search_files").run(filtered,{conn:kernel,key:"grep-filter-coordinator"});
  assert.deepEqual(filteredShared,filteredGrep.output);
  const first=await read({path:pathOf("mutable.txt"),maxBytes:24},"mutable");
  assert.ok(first.nextCursor);
  const id="read-page-"+kernel.actorId;
  await kernel.park({expectedCheckpointSeq:0,ackedSeqs:[msg.seq],headEntryId:id,
    controlState:{readCursor:first.nextCursor},appendEntries:[{
      entry_id:id,parent_id:null,kind:"read.page",data:{
        seekBytes:tail.scannedBytes, cursorBytes:more.scannedBytes, seekMs,cursorMs,
        grepCalls,grepMs,grepBytes:deepSearch.output.scannedBytes,globCalls,dirMeasure,modeMeasure,
      },
    }]});
}
await kernel.close();
