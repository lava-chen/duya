import {
  isCancelledError,
  type ToolDefinition,
  type ToolExecOutcome,
  type ToolInvokeContext,
} from "../shared.js";
import { editCapability } from "./filesystem.js";
import { subcallKey } from "./invoke-key.js";

export const MAX_VERSIONED_WRITE_BYTES = 1024 * 1024;
const MAX_EDIT_BYTES = MAX_VERSIONED_WRITE_BYTES;
const MAX_FRAGMENT = 64 * 1024;
const MAX_EDITS = 16;
const MAX_REPLACEMENTS = 1024;

type Replacement = { oldText: string; newText: string };
type Span = { start: number; end: number; text: string };
type Candidate = {line: number; excerpt: string};
export type EditKernel = Pick<ToolInvokeContext["kernel"],"invoke">;
export type EditOptions = Pick<ToolInvokeContext,"idempotencyKey"|"onStart"|"abortSignal">;
export type PreparedEditWrite = {
  path: string; data: string; encoding: "utf8"; edit_version: string; create_parents: false;
  precondition: {mode:"if_match";etag:string};
};
type Plan = {kind:"unchanged"} | {kind:"write";args:PreparedEditWrite;replacements:number};

export class EditMatchError extends Error {
  constructor(readonly code: string, message: string, readonly candidates: readonly Candidate[] = []) {
    super(message);
  }
}

const oldTextSpec = {type:"string", minLength:1, maxLength:MAX_FRAGMENT, description:"Exact nonempty text from Read, with enough context to identify one location"};
const newTextSpec = {type:"string", maxLength:MAX_FRAGMENT, description:"Literal replacement. Use an explicit empty string only to delete the matched text"};
export const EDIT_DESCRIPTION =
  "Edit an existing UTF-8 file at the version returned by Read. Replace one unique exact fragment, or submit multiple non-overlapping edits against the same original in one atomic write. CRLF is matched as a line break; the file's line endings and BOM are preserved. If the file changed or the match is not unique, read it again. Use replaceAll only when every occurrence should change.";
export const EDIT_INPUT_SCHEMA = {
  type:"object", additionalProperties:false, required:["path","version"],
  properties:{
    path:{type:"string",minLength:1,maxLength:1024,description:"Absolute authorized file path used by Read"},
    version:{type:"string",minLength:72,maxLength:72,description:"Pass the exact version field returned by Read for this file"},
    oldText:oldTextSpec,newText:newTextSpec,
    replaceAll:{type:"boolean",description:"For a single replacement only; replace every exact occurrence (default false)"},
    edits:{
      type:"array",minItems:1,maxItems:MAX_EDITS,description:"Multiple disjoint single-match edits; do not also supply oldText, newText, or replaceAll",
      items:{type:"object",properties:{oldText:oldTextSpec,newText:newTextSpec},required:["oldText","newText"],additionalProperties:false},
    },
  },
  oneOf:[
    {required:["oldText","newText"],not:{required:["edits"]}},
    {required:["edits"],not:{anyOf:[{required:["oldText"]},{required:["newText"]},{required:["replaceAll"]}]}},
  ],
};

const normalize = (str:string) => str.replace(/\r\n/g,"\n");
function validateFragment(value: unknown, key: string, allowEmpty: boolean): string {
  if (typeof value !== "string" || (!allowEmpty && !value) || value.length > MAX_FRAGMENT ||
      value.includes("\0") || Buffer.from(value).toString("utf8") !== value) {
    throw new Error(`${key} must be ${allowEmpty ? "an explicit string" : "a nonempty string"} of valid UTF-8 text (max ${MAX_FRAGMENT} characters)`);
  }
  return normalize(value);
}

function replacement(value: unknown): Replacement {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Each edit must be an object");
  const obj = value as Record<string,unknown>;
  if (Object.keys(obj).some(key => key !== "oldText" && key !== "newText")) throw new Error("Unknown field in edits item");
  return {oldText:validateFragment(obj.oldText,"oldText",false), newText:validateFragment(obj.newText,"newText",true)};
}

export function validateVersionedWritePath(path:unknown):string {
  if (typeof path !== "string" || !path.startsWith("/") || path.length > 1024 ||
      path.includes("\0") || path.split("/").includes("..") || path.endsWith("/")) {
    throw new Error("Use an absolute authorized file path");
  }
  return path;
}

export function requireReadVersion(version:unknown):string {
  if (typeof version !== "string" || !/^text-v1:[a-f0-9]{64}$/.test(version)) {
    throw new Error("Read the file first and pass the exact version returned by Read");
  }
  return version;
}

export function versionedWriteArgs(path:string,data:string,version:string,etag:string):PreparedEditWrite {
  return {path,data,encoding:"utf8",create_parents:false,edit_version:version,precondition:{mode:"if_match",etag}};
}

function validateInput(input: Record<string,unknown>) {
  if (Object.keys(input).some(key=>!Object.hasOwn(EDIT_INPUT_SCHEMA.properties,key))) throw new Error("Unknown Edit input field");
  const path=validateVersionedWritePath(input.path);
  const version=requireReadVersion(input.version);
  if (input.replaceAll !== undefined && typeof input.replaceAll !== "boolean") throw new Error("replaceAll must be a boolean");
  let edits: Replacement[];
  if (input.edits !== undefined) {
    if (input.oldText !== undefined || input.newText !== undefined || input.replaceAll !== undefined ||
        !Array.isArray(input.edits) || input.edits.length < 1 || input.edits.length > MAX_EDITS) {
      throw new Error(`Use either oldText/newText or 1–${MAX_EDITS} edits with no replaceAll`);
    }
    edits = input.edits.map(replacement);
  } else {
    edits = [replacement({oldText:input.oldText,newText:input.newText})];
  }
  return {path,version,edits,replaceAll:input.replaceAll === true};
}

function detailsAt(content:string, offsets:number[]): Candidate[] {
  return offsets.slice(0,3).map(offset=>{
    const start=offset===0 ? 0 : content.lastIndexOf("\n",offset-1)+1;
    const end=content.indexOf("\n",offset);
    const remaining=content.slice(start,end<0 ? undefined : end);
    const prefix=content.slice(0,offset);
    return {line:prefix.split("\n").length,excerpt:remaining.length>120 ? remaining.slice(0,119)+"…" : remaining};
  });
}

function alternatives(content:string, fragment:string): Candidate[] {
  const target=fragment.split("\n").map(line=>line.trim()).find(line=>line.length>=3);
  if (!target) return [];
  const offsets:number[]=[];
  let start=0;
  for(const line of content.split("\n")){
    if(line.trim()===target || line.includes(target)){
      offsets.push(start);
      if(offsets.length===3) break;
    }
    start+=line.length+1;
  }
  return detailsAt(content,offsets);
}

function failMatch(code:string, label:string, hint:string, candidates:Candidate[] = []): never {
  const where=candidates.length ? " Candidate lines: "+candidates.map(c=>`L${c.line}: ${JSON.stringify(c.excerpt)}`).join("; ")+".":"";
  throw new EditMatchError(code,`${label}.${where} ${hint}`,candidates);
}

function planText(content:string, edits:Replacement[], replaceAll:boolean): {content:string;replacements:number} {
  const bom = content.startsWith("\uFEFF") ? "\uFEFF" : "";
  const raw = bom ? content.slice(1) : content;
  const crlf:number[]=[];
  for(const hit of raw.matchAll(/\r\n/g)) crlf.push(hit.index-crlf.length);
  const original = crlf.length ? normalize(raw) : raw;
  const toRaw = (index:number) => {
    let lo=0,hi=crlf.length;
    while(lo<hi){
      const mid=(lo+hi)>>>1;
      if(crlf[mid]!<index) lo=mid+1; else hi=mid;
    }
    return index+lo;
  };
  const spans:Span[]=[];
  for(const [i,{oldText,newText}] of edits.entries()){
    const first=original.indexOf(oldText);
    const label=edits.length>1 ? `Edit ${i+1}`: "Edit";
    if(first<0) failMatch("EDIT_NOT_FOUND",`${label}: oldText not found`,"Read the candidate range and retry with exact text.",alternatives(original,oldText));
    const second=original.indexOf(oldText,first+1);
    if(!replaceAll&&second>=0){
      const third=original.indexOf(oldText,second+1);
      failMatch("EDIT_AMBIGUOUS",`${label}: oldText matched multiple locations`,"Read the intended range and include more unique context.",detailsAt(original,third<0?[first,second]:[first,second,third]));
    }
    let previousEnd=-1;
    for(let pos=first;pos>=0;pos=replaceAll ? original.indexOf(oldText,pos+1):-1){
      if(pos<previousEnd) failMatch("EDIT_OVERLAP","replaceAll matches overlap","Specify non-overlapping edits instead.",detailsAt(original,[pos]));
      previousEnd=pos+oldText.length;
      if(spans.length>=MAX_REPLACEMENTS) throw new Error("Too many replacements; narrow the edit");
      spans.push({start:pos,end:previousEnd,text:newText});
    }
  }
  spans.sort((a,b)=>a.start-b.start);
  let end=0;
  for(const span of spans){
    if(span.start<end) failMatch("EDIT_OVERLAP","Edits overlap in the original file","Merge them into one edit.",detailsAt(original,[span.start]));
    end=span.end;
  }

  const pieces=[bom];
  let before=0, changed=0;
  let outputBytes=Buffer.byteLength(bom);
  const append=(piece:string)=>{
    outputBytes+=Buffer.byteLength(piece);
    if(outputBytes>MAX_EDIT_BYTES) throw new Error("Edited file would exceed the 1 MiB Edit limit");
    pieces.push(piece);
  };
  for(const span of spans){
    const start=toRaw(span.start), finish=toRaw(span.end);
    const replaced=raw.slice(start,finish);
    const endings=replaced.match(/\r\n|\n/g)??[];
    const following=raw.indexOf("\n",finish);
    const previous=raw.lastIndexOf("\n",Math.max(0,start-1));
    const surrounding=following>=0?following:previous;
    const fallback=endings[0]??(surrounding>0&&raw[surrounding-1]==="\r"?"\r\n":"\n");
    let newline=0;
    const replacement=span.text.replace(/\n/g,()=>endings[newline++]??fallback);
    append(raw.slice(before,start));
    append(replacement);
    if(replacement!==replaced) changed++;
    before=finish;
  }
  append(raw.slice(before));
  return {content:pieces.join(""),replacements:changed};
}

export async function readVersionedWriteSnapshot(kernel:EditKernel,path:string,version:string,opts:EditOptions) {
  opts.abortSignal?.throwIfAborted();
  const reply=await kernel.invoke("/fs","read",{path,edit_version:version},{
    idempotencyKey:subcallKey(opts.idempotencyKey,"edit-snapshot",{path,version}), onStart:opts.onStart, signal:opts.abortSignal,
  });
  opts.abortSignal?.throwIfAborted();
  const out=reply.output;
  if(!out || typeof out!=="object" || Array.isArray(out) || out.edit_version!==version){
    throw new Error("This execution environment did not return a version-bound Edit snapshot; update its Kernel or worker");
  }
  if(out.encoding!=="utf8" || typeof out.data!=="string" || out.data.includes("\0")) throw new Error("Edit requires UTF-8 text, not binary/Base64 content");
  const bytes=Buffer.byteLength(out.data);
  if(out.eof!==true || out.total_size!==bytes || out.bytes_read!==bytes || bytes>MAX_EDIT_BYTES){
    throw new Error("Cannot edit: complete file content is unavailable");
  }
  if(typeof out.etag!=="string" || !/^sha256:[a-f0-9]{64}$/.test(out.etag)) throw new Error("Cannot edit: the file checksum is unavailable");
  return {data:out.data,etag:out.etag};
}

export async function prepareVersionedEdit(kernel: EditKernel, input: Record<string,unknown>, opts: EditOptions): Promise<Plan> {
  const {path,version,edits,replaceAll}=validateInput(input);
  const out=await readVersionedWriteSnapshot(kernel,path,version,opts);
  const edited=planText(out.data,edits,replaceAll);
  if(!edited.replacements) return {kind:"unchanged"};
  if(Buffer.byteLength(JSON.stringify(edited.content))>2*1024*1024) throw new Error("Edited file exceeds the Edit transport budget");
  return {kind:"write",replacements:edited.replacements,args:versionedWriteArgs(path,edited.content,version,out.etag)};
}

export function createEditTool(): ToolDefinition {
  return {
    capability:editCapability,readOnly:false,
    definition:{name:"edit",description:EDIT_DESCRIPTION,inputSchema:EDIT_INPUT_SCHEMA},
    async execute(input,ctx):Promise<ToolExecOutcome>{
      try{
        const plan=await prepareVersionedEdit(ctx.kernel,input,ctx);
        if(plan.kind==="unchanged") return {kind:"done",ok:true,output:{changed:false,replacements:0}};
        ctx.abortSignal?.throwIfAborted();
        const write=await ctx.kernel.invoke("/fs","write",plan.args,{
          idempotencyKey:ctx.idempotencyKey,onTrap:"return_pending",onStart:ctx.onStart,signal:ctx.abortSignal,
        });
        if(write.effect_status==="trap_pending"&&write.trap_id) return {
          kind:"trap_pending",callId:write.call_id,trapId:write.trap_id,idempotencyKey:ctx.idempotencyKey,
          resource:"/fs",action:"write",args:plan.args,
        };
        const output=write.output;
        return {kind:"done",callId:write.call_id,ok:true,output:{
          ...(output&&typeof output==="object"&&!Array.isArray(output)?output:{}),changed:true,replacements:plan.replacements,
        }};
      }catch(err){
        if(isCancelledError(err)||ctx.abortSignal?.aborted) throw err;
        const info=err as {code?:unknown;callId?:unknown}|undefined;
        return {
          kind:"done",ok:false, ...(typeof info?.callId==="string"?{callId:info.callId}:{}),
          output:err instanceof EditMatchError?{code:err.code,candidates:err.candidates}:null,
          error:info?.code==="VERSION_CONFLICT"?"File changed since Read; read it again and confirm the intended edit.":err instanceof Error?err.message:String(err),
        };
      }
    },
  };
}
