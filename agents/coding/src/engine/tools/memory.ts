import type { CapabilityGrant, JsonValue } from "@duya-ai/protocol";
import { isCancelledError, type ToolDefinition } from "../shared.js";
import { resourceCapability } from "./mcp.js";

export function memoryResource(grants: readonly CapabilityGrant[]): string | undefined {
  return grants.find(grant => grant.policy !== "deny" &&
    /^\/ext\/memory(?:-[a-f0-9]{32})?\/project$/.test(grant.resource_pattern))?.resource_pattern;
}

export function createMemoryTools(resource = "/ext/memory/project"): ToolDefinition[] {
  return [
    ["wiki","Search approved project Wiki topics.",["query"]],
    ["page","Read an approved Wiki topic and its linked notes.",["topic"]],
    ["note","Read an approved memory note and its evidence references.",["entry_id"]],
    ["trace","Search authorized project evidence when memory is missing or needs verification. Use focused keywords (up to 512 UTF-8 bytes).",["query"]],
    ["propose","Stage a useful new project lesson against a quoted source. Does not publish it. Category: convention, pitfall, or status.",
      ["key","category","value","session_id","entry_id","quote"]],
  ].map(([op,description,required])=>{
    const action=op as string;
    const keys=required as string[];
    return {
      capability:resourceCapability(resource,action),
      readOnly:action!=="propose",
      definition:{name:"memory_"+action,description:String(description),inputSchema:{type:"object",
        properties:Object.fromEntries(keys.map(k=>[k,{type:"string",...(action==="trace"&&k==="query"?{maxLength:512}:{})}])),required:keys,additionalProperties:false}},
      async execute(args,ctx){
        try{
          const res=await ctx.kernel.invoke(resource,action,args as JsonValue,{idempotencyKey:ctx.idempotencyKey,
            onTrap:"return_pending",onStart:ctx.onStart});
          if(res.effect_status==="trap_pending") return {kind:"trap_pending",callId:res.call_id,trapId:res.trap_id??"",
            idempotencyKey:ctx.idempotencyKey,resource,action,args};
          return {kind:"done",callId:res.call_id,ok:true,output:res.output};
        }catch(error){
          if(isCancelledError(error)) throw error;
          return {kind:"done",ok:false,output:null,error:"Memory request denied or unavailable"};
        }
      },
    };
  });
}
