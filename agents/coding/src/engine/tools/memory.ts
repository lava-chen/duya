import type { CapabilityGrant, JsonValue } from "@duya-ai/protocol";
import type { MemoryAdapter } from "@duya-ai/harness-sdk/memory";
import type { MemoryInputs } from "@duya-ai/harness-sdk/memory-contract";
import { isCancelledError, type ToolDefinition } from "../shared.js";
import { resourceCapability } from "./mcp.js";

/** Coding owns tool presentation; discovery and routing stay in the public SDK. */
export function createContractMemoryTools(adapter: MemoryAdapter): ToolDefinition[] {
  return adapter.tools().map(definition => {
    const action = definition.name.slice("memory_".length) as Exclude<keyof MemoryInputs, "bindings" | "startup">;
    return {
      definition,
      readOnly: action !== "propose",
      capability: { kind: "resources", targets: adapter.bindings().filter(binding => binding.actions.includes(action))
        .map(binding => ({ resource: binding.resource, action })) },
      async execute(args, ctx) {
        try {
          const route = adapter.route(action, args as never);
          const result = await adapter.invoke(action, args as never, { idempotencyKey: ctx.idempotencyKey,
            onTrap: "return_pending", onStart: ctx.onStart, signal: ctx.abortSignal });
          if (result.effect_status === "trap_pending") return { kind: "trap_pending", callId: result.call_id,
            trapId: result.trap_id ?? "", idempotencyKey: ctx.idempotencyKey, resource: route.resource,
            action, args: route.args as Record<string, unknown> };
          return { kind: "done", callId: result.call_id, ok: true, output: result.output };
        } catch (error) {
          if (isCancelledError(error)) throw error;
          return { kind: "done", ok: false, output: null, error: "Memory request denied or unavailable" };
        }
      },
    };
  });
}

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
