import {describe,expect,it,vi} from "vitest";
import {createWriteTool} from "./write.js";
import type {ToolInvokeContext} from "../shared.js";

const path="/workspace/note.txt",version="text-v1:"+"a".repeat(64),etag="sha256:"+"b".repeat(64);
function harness(snapshot:Record<string,unknown>={}){
  const invoke=vi.fn(async(_res:string,action:string,_args:unknown,_opts:unknown)=>action==="read"?
    {call_id:"r",output:{data:"old",encoding:"utf8",edit_version:version,eof:true,total_size:3,bytes_read:3,etag,...snapshot}}:
    {call_id:"w",output:{etag:"new",bytes_written:3}});
  const ctx={idempotencyKey:"write-test",kernel:{invoke}} as unknown as ToolInvokeContext;
  return {invoke,ctx};
}
describe("guarded write",()=>{
  it("defaults to exclusive create, without a speculative read",async()=>{
    const {invoke,ctx}=harness();
    expect(await createWriteTool().execute({path,data:""},ctx)).toMatchObject({ok:true});
    expect(invoke).toHaveBeenCalledExactlyOnceWith("/fs","write",{
      path,data:"",encoding:"utf8",create_parents:true,precondition:{mode:"must_not_exist"},
    },expect.objectContaining({onTrap:"return_pending"}));
  });
  it.each([
    {path},{path,data:5},{path,data:"\u0000"},{path,data:"\ud800"},
    {path,data:"new",mode:"replace"},{path,data:"new",version},
    {path,data:"new",mode:"create",version},{path,data:"new",mode:"other"},
    {path,data:"界".repeat(360_000)},
  ])("rejects invalid input without I/O %#",async input=>{
    const {invoke,ctx}=harness();
    expect(await createWriteTool().execute(input,ctx)).toMatchObject({ok:false});
    expect(invoke).not.toHaveBeenCalled();
  });
  it("uses the snapshot and the original version for intentional replacement",async()=>{
    const {invoke,ctx}=harness();
    expect(await createWriteTool().execute({path,data:"new",mode:"replace",version},ctx)).toMatchObject({ok:true});
    expect(invoke.mock.calls.map(c=>c.slice(0,3))).toEqual([
      ["/fs","read",{path,edit_version:version}],
      ["/fs","write",{path,data:"new",encoding:"utf8",edit_version:version,create_parents:false,precondition:{mode:"if_match",etag}}],
    ]);
  });
  it("refuses unversioned snapshots, binary files and changed versions",async()=>{
    const bad=harness({edit_version:undefined});
    const binary=harness({encoding:"base64"});
    const input={path,data:"new",mode:"replace",version};
    expect(await createWriteTool().execute(input,bad.ctx)).toMatchObject({ok:false});
    expect(await createWriteTool().execute(input,binary.ctx)).toMatchObject({ok:false});
    expect(bad.invoke).toHaveBeenCalledTimes(1);
    expect(binary.invoke).toHaveBeenCalledTimes(1);
    const stale=harness();
    stale.invoke.mockRejectedValueOnce(Object.assign(new Error("stale snapshot"),{code:"VERSION_CONFLICT",callId:"r"}));
    expect(await createWriteTool().execute(input,stale.ctx)).toMatchObject({ok:false,callId:"r",error:expect.stringContaining("File changed since Read")});
    expect(stale.invoke).toHaveBeenCalledTimes(1);
  });
  it("does not write when the full replacement is unchanged",async()=>{
    const {invoke,ctx}=harness();
    expect(await createWriteTool().execute({path,data:"old",mode:"replace",version},ctx)).toMatchObject({ok:true,output:{changed:false}});
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it("surfaces a create conflict without retry or fallback to overwrite",async()=>{
    const {invoke,ctx}=harness();
    invoke.mockRejectedValueOnce(Object.assign(new Error("already exists"),{code:"VERSION_CONFLICT",callId:"w"}));
    expect(await createWriteTool().execute({path,data:"new"},ctx)).toMatchObject({
      ok:false,callId:"w",error:expect.stringContaining("File already exists; it was not overwritten"),
    });
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
