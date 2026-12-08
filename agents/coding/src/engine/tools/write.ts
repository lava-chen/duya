import { isCancelledError, type ToolDefinition, type ToolExecOutcome } from "../shared.js";
import { writeCapability } from "./filesystem.js";
import {
  MAX_VERSIONED_WRITE_BYTES, readVersionedWriteSnapshot, requireReadVersion,
  validateVersionedWritePath, versionedWriteArgs, type EditKernel,
  type EditOptions, type PreparedEditWrite,
} from "./edit.js";

type CreateArgs = {path:string;data:string;encoding:"utf8";create_parents:true;precondition:{mode:"must_not_exist"}};
type WritePlan = {kind:"unchanged"} | {kind:"create";args:CreateArgs} | {kind:"replace";args:PreparedEditWrite};

export const WRITE_DESCRIPTION =
  "Write a complete UTF-8 file. Create (default) only writes a new path and never overwrites. Replace requires mode=replace and the exact version from Read. For local changes to part of an existing file, use Edit instead.";
export const WRITE_INPUT_SCHEMA = {
  type:"object",additionalProperties:false,required:["path","data"],
  properties:{
    path:{type:"string",minLength:1,maxLength:1024,description:"Absolute authorized file path"},
    data:{type:"string",maxLength:MAX_VERSIONED_WRITE_BYTES,description:"Complete UTF-8 text (up to 1 MiB in bytes). An explicit empty string writes an empty file."},
    mode:{type:"string",enum:["create","replace"],description:"Create a new file (default); use replace only for an intentional full rewrite."},
    version:{type:"string",minLength:72,maxLength:72,description:"Required for replace, forbidden for create. Copy the exact version from Read."},
  },
  oneOf:[
    {properties:{mode:{const:"create"}},not:{required:["version"]}},
    {properties:{mode:{const:"replace"}},required:["mode","version"]},
  ],
};

export class WriteConflict extends Error {
  constructor(readonly mode:"create"|"replace",cause:unknown) {
    super(mode==="create"
      ? "File already exists; it was not overwritten. Use another path or Read it before choosing Edit or an intentional replacement."
      : "File changed since Read; it was not overwritten. Read the latest version before attempting another edit.",{cause});
  }
}

export function writeConflict(mode:"create"|"replace",err:unknown) {
  if(err&&typeof err==="object"&&"code" in err&&err.code==="VERSION_CONFLICT") return new WriteConflict(mode,err);
  return err;
}

export async function prepareWrite(kernel:EditKernel,input:Record<string,unknown>,opts:EditOptions):Promise<WritePlan>{
  if(Object.keys(input).some(key=>!Object.hasOwn(WRITE_INPUT_SCHEMA.properties,key))) throw new Error("Unknown Write input field");
  const path=validateVersionedWritePath(input.path);
  const {data,version}=input;
  const mode=input.mode===undefined?"create":input.mode;
  if(mode!=="create"&&mode!=="replace") throw new Error("Write mode must be create or replace");
  if(typeof data!=="string"||data.includes("\0")||Buffer.byteLength(data)>MAX_VERSIONED_WRITE_BYTES||
    Buffer.from(data).toString("utf8")!==data) throw new Error("Write requires explicit UTF-8 text up to 1 MiB; use an empty string only for an empty file");
  if(Buffer.byteLength(JSON.stringify(data))>2*1024*1024) throw new Error("Write content exceeds the transport budget");
  opts.abortSignal?.throwIfAborted();
  if(mode==="create"){
    if(version!==undefined) throw new Error("Version is only accepted with mode=replace; create never overwrites");
    return {kind:"create",args:{path,data,encoding:"utf8",precondition:{mode:"must_not_exist"},create_parents:true}};
  }
  const expected=requireReadVersion(version);
  try{
    const snap=await readVersionedWriteSnapshot(kernel,path,expected,opts);
    return snap.data===data?{kind:"unchanged"}:{kind:"replace",args:versionedWriteArgs(path,data,expected,snap.etag)};
  }catch(err){
    throw writeConflict("replace",err);
  }
}

export function createWriteTool(): ToolDefinition {
  return {
    capability:writeCapability,readOnly:false,
    definition:{name:"write",description:WRITE_DESCRIPTION,inputSchema:WRITE_INPUT_SCHEMA},
    async execute(input,ctx):Promise<ToolExecOutcome>{
      try{
        const plan=await prepareWrite(ctx.kernel,input,ctx);
        if(plan.kind==="unchanged") return {kind:"done",ok:true,output:{changed:false}};
        ctx.abortSignal?.throwIfAborted();
        const res=await ctx.kernel.invoke("/fs","write",plan.args,{
          idempotencyKey:ctx.idempotencyKey,onTrap:"return_pending",onStart:ctx.onStart,signal:ctx.abortSignal,
        }).catch(err=>{throw writeConflict(plan.kind,err);});
        if(res.effect_status==="trap_pending"&&res.trap_id){
          return {kind:"trap_pending",callId:res.call_id,trapId:res.trap_id,idempotencyKey:ctx.idempotencyKey,
            resource:"/fs",action:"write",args:plan.args};
        }
        return {kind:"done",callId:res.call_id,ok:true,output:res.output};
      }catch(err){
        if(isCancelledError(err)||ctx.abortSignal?.aborted) throw err;
        const original=err instanceof WriteConflict?err.cause:err;
        return {kind:"done",ok:false,output:null,
          ...(original&&typeof original==="object"&&"callId" in original&&typeof original.callId==="string"?{callId:original.callId}:{}),
          error:err instanceof Error?err.message:String(err)};
      }
    },
  };
}
