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
    const out=await createEditTool().execute({...input,oldText:"const   example=1;\nother();"},spacing.ctx);
    expect(out).toMatchObject({ok:false,output:{code:"EDIT_NOT_FOUND",candidates:[{line:1}]}});
    expect(spacing.write).not.toHaveBeenCalled();
  });
  it("matches trailing whitespace uniquely via tier 2 fallback while preserving CRLF",async()=>{
    const f=fixture({data:"alpha   \r\nbeta\t \r\ngamma\r\n"});
    const out=await createEditTool().execute({path,version,oldText:"alpha\nbeta",newText:"ALPHA\nBETA"},f.ctx);
    expect(out).toMatchObject({ok:true,output:{changed:true,replacements:1}});
    expect(f.invoke.mock.calls[1]![2]).toMatchObject({
      data:"ALPHA\r\nBETA\r\ngamma\r\n",
      precondition:{mode:"if_match",etag},
      edit_version:version,
    });
  });
  it("matches leading and trailing whitespace uniquely via tier 3 fallback while preserving BOM and CRLF",async()=>{
    const f=fixture({data:"\ufeff  const   example=1;  \r\n  next();\r\n"});
    const out=await createEditTool().execute({path,version,oldText:"const   example=1;\nnext();\n",newText:"const   example=2;\nnext();\n"},f.ctx);
    expect(out).toMatchObject({ok:true,output:{changed:true,replacements:1}});
    expect(f.invoke.mock.calls[1]![2]).toMatchObject({
      data:"\ufeffconst   example=2;\r\nnext();\r\n",
      precondition:{mode:"if_match",etag},
    });
  });
  it("matches Unicode smart quotes, dashes, and typographic spaces via tier 4 fallback",async()=>{
    const f=fixture({data:"  // \u201Chello\u201D \u2014 it\u2019s\u00A0a\u3000test\u2013run\r\n"});
    const out=await createEditTool().execute({
      path,version,
      oldText:"// \"hello\" - it's a test-run",
      newText:"// \"updated\" - done",
    },f.ctx);
    expect(out).toMatchObject({ok:true,output:{changed:true,replacements:1}});
    expect(f.invoke.mock.calls[1]![2]).toMatchObject({
      data:"// \"updated\" - done\r\n",
      precondition:{mode:"if_match",etag},
    });
  });
  it("rejects ambiguous fuzzy matches with EDIT_AMBIGUOUS and candidate excerpts",async()=>{
    const f=fixture({data:"  const label = \u201Cdup\u201D;\n  other();\n\tconst label = \u201Cdup\u201D;\n"});
    const out=await createEditTool().execute({path,version,oldText:"const label = \"dup\";",newText:"const label = \"one\";"},f.ctx);
    expect(out).toMatchObject({
      ok:false,
      output:{
        code:"EDIT_AMBIGUOUS",
        candidates:[
          {line:1,excerpt:"  const label = \u201Cdup\u201D;"},
          {line:3,excerpt:"\tconst label = \u201Cdup\u201D;"},
        ],
      },
    });
    expect(f.write).not.toHaveBeenCalled();
  });
  it("keeps replaceAll strictly exact and never matches fuzzy-only or whitespace-only patterns",async()=>{
    const f=fixture({data:"  target\n  target\n"});
    const out=await createEditTool().execute({path,version,oldText:"target  ",newText:"next",replaceAll:true},f.ctx);
    expect(out).toMatchObject({ok:false,output:{code:"EDIT_NOT_FOUND"}});
    expect(f.write).not.toHaveBeenCalled();

    const blank=fixture({data:"first\n\nlast\n"});
    const blankOut=await createEditTool().execute({path,version,oldText:"   ",newText:"x"},blank.ctx);
    expect(blankOut).toMatchObject({ok:false,output:{code:"EDIT_NOT_FOUND"}});
    expect(blank.write).not.toHaveBeenCalled();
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
  it("edits genuinely line-numbered files verbatim on attempt 1 without stripping",async()=>{
    const f=fixture({data:"12→const value = 1;\n13→return value;\n"});
    const out=await createEditTool().execute({
      path,version,
      oldText:"12→const value = 1;\n13→return value;",
      newText:"12→const value = 2;\n13→return value;",
    },f.ctx);
    expect(out).toMatchObject({ok:true,output:{changed:true,replacements:1}});
    expect((out as {output:Record<string,unknown>}).output).not.toHaveProperty("lineNumberPrefixesStripped");
    expect(f.invoke.mock.calls[1]![2]).toMatchObject({
      data:"12→const value = 2;\n13→return value;\n",
      precondition:{mode:"if_match",etag},
      edit_version:version,
    });
  });
  it.each([
    ["arrow","12→alpha\n13→beta","12→ALPHA\n13→BETA"],
    ["tab","12\talpha\n13\tbeta","12\tALPHA\n13\tBETA"],
    ["colon","12: alpha\n13: beta","12: ALPHA\n13: BETA"],
    ["pipe","12| alpha\n13| beta","12| ALPHA\n13| BETA"],
  ])("retries with stripped %s line-number prefixes and flags the output",async(_style,oldText,newText)=>{
    const f=fixture({data:"\ufeffalpha\r\nbeta\r\ngamma\r\n"});
    const out=await createEditTool().execute({path,version,oldText,newText},f.ctx);
    expect(out).toMatchObject({
      ok:true,
      output:{changed:true,replacements:1,lineNumberPrefixesStripped:true},
    });
    expect(f.invoke.mock.calls[1]![2]).toMatchObject({
      data:"\ufeffALPHA\r\nBETA\r\ngamma\r\n",
      precondition:{mode:"if_match",etag},
      edit_version:version,
    });
  });
  it("reports lineNumberPrefixesStripped on a no-op match after retry without writing",async()=>{
    const f=fixture({data:"alpha\nbeta\n"});
    const out=await createEditTool().execute({
      path,version,
      oldText:"1→alpha",
      newText:"1→alpha",
    },f.ctx);
    expect(out).toMatchObject({
      ok:true,
      output:{changed:false,replacements:0,lineNumberPrefixesStripped:true},
    });
    expect(f.write).not.toHaveBeenCalled();
  });
  it("rethrows the original EDIT_NOT_FOUND error when the stripped retry fails",async()=>{
    const f=fixture({data:"dup\ndup\n"});
    const out=await createEditTool().execute({
      path,version,
      oldText:"12→dup",
      newText:"12→unique",
    },f.ctx);
    expect(out).toMatchObject({
      ok:false,
      output:{code:"EDIT_NOT_FOUND"},
      error:expect.stringContaining("oldText not found"),
    });
    expect(f.write).not.toHaveBeenCalled();
  });
});
