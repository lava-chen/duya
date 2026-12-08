import { expect, it, vi } from "vitest";
import type { CapabilityGrant, ResourceDescriptor } from "@duya-ai/protocol";
import { assertInheritedEnvironment, listWorkerModels, resolveWorkerModel } from "./worker-launch.js";

const constraints = {
  path_prefixes:null,allowed_hosts:null,allowed_methods:null,allowed_programs:null,allowed_harnesses:null,
  max_timeout_ms:2500,max_bytes:null,allowed_secrets:null,extra:null,
};
const grant=(pattern:string,policy:CapabilityGrant["policy"],expires:number|null=null):CapabilityGrant=>({
  actor_id:"root",grant_id:`${pattern}:${policy}`,resource_pattern:pattern,policy,actions:["*"],
  constraints,expires_at_ms:expires,revoked_at_ms:null,created_at_ms:1,
});
const model=(id:string):ResourceDescriptor=>({
  resource:`/models/${id}`,action:"complete",args_schema:{},result_schema:{},side_effect:false,fast_path:false,
});
const conn={listResources:vi.fn(async()=>[model("default"),model("worker"),model("nested/route")])};

it("narrows the effective profile without broadening exact approval or constraints",async()=>{
  const expires=Date.now()+60_000;
  expect(await resolveWorkerModel(conn,[grant("/models/*","allow"),grant("/models/worker","ask",expires)],"worker"))
    .toEqual({resource_pattern:"/models/worker",actions:["complete"],policy:"ask",constraints,expires_at_ms:expires});
});
it("excludes explicitly denied, unmounted and path-like profile IDs",async()=>{
  const grants=[grant("/models/*","allow"),grant("/models/worker","deny")];
  expect(await listWorkerModels(conn,grants)).toEqual(["default"]);
  for(const id of ["worker","unknown","nested/route"])await expect(resolveWorkerModel(conn,grants,id)).rejects.toThrow(/not available to this project/);
});
it("accepts only an inherited target environment",()=>{
  expect(()=>assertInheritedEnvironment(undefined,"local:default")).not.toThrow();
  expect(()=>assertInheritedEnvironment("local:default","local:default")).not.toThrow();
  expect(()=>assertInheritedEnvironment("ssh:other","local:default")).toThrow(/cross-environment/);
});
