import { describe, expect, it, vi } from "vitest";
import type { ToolInvokeContext } from "../shared.js";
import { createEditTool } from "./edit.js";

const path = "/workspace/test.txt";
const version = "text-v1:"+"1".repeat(64);
const etag = "sha256:"+"2".repeat(64);
const data = "before old after\r\n";
const input = { path,version,oldText:"old",newText:"$&$1" };

function fixture(readOutput: Record<string, unknown> = {}, write = vi.fn(async()=>({call_id:"write",output:{etag:"new"}}))) {
  const content=typeof readOutput.data==="string"?readOutput.data:data;
  const bytes=Buffer.byteLength(content);
  const read=vi.fn(async()=>({
    call_id:"read",output:{data:content,encoding:"utf8",eof:true,total_size:bytes,bytes_read:bytes,etag,edit_version:version,...readOutput},
  }));
  const invoke=vi.fn(async(_resource:string,action:string,_args:unknown,_options:unknown)=>action==="read"?read():write());
  const ctx={idempotencyKey:"edit-test",kernel:{invoke}} as unknown as ToolInvokeContext;
  return {ctx,invoke,write};
}

describe("versioned coding edit",()=>{
  it("reads the shown version, preserves surrounding bytes and writes literal data with CAS",async()=>{
    const {ctx,invoke}=fixture();
    expect(await createEditTool().execute(input,ctx)).toMatchObject({kind:"done",ok:true,output:{changed:true,replacements:1}});
    expect(invoke).toHaveBeenNthCalledWith(1,"/fs","read",{path,edit_version:version},expect.anything());
    expect(invoke).toHaveBeenNthCalledWith(2,"/fs","write",{
      path,data:"before $&$1 after\r\n",encoding:"utf8",edit_version:version,create_parents:false,precondition:{mode:"if_match",etag},
    },expect.objectContaining({idempotencyKey:"edit-test",onTrap:"return_pending"}));
  });
  it.each([
    [{eof:false},"complete file"], [{bytes_read:99},"complete file"], [{encoding:"base64"},"UTF-8"],
    [{etag:null},"checksum"], [{edit_version:undefined},"version-bound"],
  ])("does not write an unsafe snapshot %j",async(out,error)=>{
    const {ctx,invoke,write}=fixture(out);
    expect(await createEditTool().execute(input,ctx)).toMatchObject({ok:false,error:expect.stringContaining(error)});
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });
  it.each([
    {path,version,oldText:"old"},
    {...input,replaceAll:"false"},
    {...input,version:undefined},
    {...input,newText:123},
    {...input,newText:"\ud800"},
    {...input,edits:[{oldText:"old",newText:"new"}]},
  ])("rejects invalid input before opening the file %j",async(args)=>{
    const {ctx,invoke}=fixture();
    expect(await createEditTool().execute(args,ctx)).toMatchObject({ok:false});
    expect(invoke).not.toHaveBeenCalled();
  });
  it("diagnoses duplicate and whitespace-only near matches without writing",async()=>{
    const repeated=fixture({data:"old\r\n  old\n"});
    expect(await createEditTool().execute(input,repeated.ctx)).toMatchObject({
      ok:false,output:{code:"EDIT_AMBIGUOUS",candidates:[{line:1,excerpt:"old"},{line:2,excerpt:"  old"}]},
    });
    expect(repeated.write).not.toHaveBeenCalled();
    const spacing=fixture({data:"  const   example=1;\n  next();"});
    const out=await createEditTool().execute({...input,oldText:"const   example=1;\nnext();"},spacing.ctx);
    expect(out).toMatchObject({ok:false,output:{code:"EDIT_NOT_FOUND",candidates:[{line:1}]}});
    expect(spacing.write).not.toHaveBeenCalled();
  });
  it("applies disjoint edits against one original and preserves BOM and mixed line endings",async()=>{
    const {ctx,invoke}=fixture({data:"\ufefffirst\r\nold1\nuntouched\r\nold2\n"});
    const out=await createEditTool().execute({path,version,edits:[
      {oldText:"old2",newText:"old1"},{oldText:"first\nold1",newText:"FIRST\nnext"},
    ]},ctx);
    expect(out).toMatchObject({ok:true,output:{replacements:2}});
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls[1]![2]).toMatchObject({data:"\ufeffFIRST\r\nnext\nuntouched\r\nold1\n"});
  });
  it.each([
    {edits:[{oldText:"old",newText:"1"},{oldText:"old after",newText:"2"}]},
    {edits:[{oldText:"old",newText:"1"},{oldText:"does not exist",newText:"2"}]},
  ])("does not apply a batch partially",async({edits})=>{
    const {ctx,invoke}=fixture();
    expect(await createEditTool().execute({path,version,edits},ctx)).toMatchObject({ok:false});
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it("accepts explicit deletions, rejects overlapping replaceAll, and skips no-op writes",async()=>{
    const ok=fixture();
    expect(await createEditTool().execute({...input,newText:""},ok.ctx)).toMatchObject({ok:true});
    expect(ok.invoke.mock.calls[1]![2]).toMatchObject({data:"before  after\r\n"});
    const overlap=fixture({data:"aaa"});
    expect(await createEditTool().execute({...input,oldText:"aa",replaceAll:true},overlap.ctx)).toMatchObject({ok:false,output:{code:"EDIT_OVERLAP"}});
    expect(overlap.write).not.toHaveBeenCalled();
    const noOp=fixture();
    expect(await createEditTool().execute({...input,newText:"old"},noOp.ctx)).toMatchObject({ok:true,output:{changed:false}});
    expect(noOp.write).not.toHaveBeenCalled();
  });
  it("returns exactly the versioned write arguments for native approval",async()=>{
    const pending=vi.fn(async()=>({call_id:"write",output:{},effect_status:"trap_pending",trap_id:"trap"}));
    const {ctx}=fixture({},pending);
    expect(await createEditTool().execute(input,ctx)).toMatchObject({
      kind:"trap_pending",resource:"/fs",action:"write",idempotencyKey:"edit-test",trapId:"trap",
      args:{edit_version:version,precondition:{mode:"if_match",etag}},
    });
  });
  it("does not retry a conflict or swallow cancellation", async()=>{
    const conflict=vi.fn(async()=>{throw Object.assign(new Error("etag mismatch"),{code:"VERSION_CONFLICT",callId:"write"});});
    const f=fixture({},conflict);
    expect(await createEditTool().execute(input,f.ctx)).toMatchObject({ok:false,callId:"write",error:expect.stringContaining("read it again")});
    expect(conflict).toHaveBeenCalledTimes(1);
    const ctrl=new AbortController();
    ctrl.abort(new Error("cancelled"));
    await expect(createEditTool().execute(input,{...f.ctx,abortSignal:ctrl.signal})).rejects.toThrow("cancelled");
    expect(f.invoke).toHaveBeenCalledTimes(2);
  });
});
