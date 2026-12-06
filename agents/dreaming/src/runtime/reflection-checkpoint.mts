import { digest, fields, identifier, sourceRef, type SourceRef } from "../model.mts";

type ProjectionValue =
  | {kind:"read"; ref:SourceRef}
  | {kind:"search"; hits:(SourceRef&{score:number})[]}
  | {kind:"notes"; keys:string[]};
export type ReflectionProjection=ProjectionValue&{hash:string};
export type ReflectionCheckpoint={v:1; key:string; profile:string; binding:string; resource:string; modelResource?:string; steps:ReflectionProjection[]};
export const reflectionJobPrefix=(key:string)=>"/ext/dream-reflect-"+digest(key).slice(0,32)+"/";
export const reflectionJobResource=(key:string)=>reflectionJobPrefix(key)+"project";
export const reflectionModelPrefix=(key:string)=>"/ext/dream-model-"+digest(key).slice(0,32)+"/";
export function parseReflectionModelResource(raw:unknown,key:string,profile:string):string|undefined {
  if(raw===undefined)return;
  if(raw!==reflectionModelPrefix(key)+profile)throw new Error("Invalid reflection model binding");
  return raw as string;
}
export function parseReflectionResource(raw:unknown,key:string):string {
  if(raw!=="/ext/memory/project"&&raw!==reflectionJobResource(key))throw new Error("Invalid reflection resource binding");
  return raw;
}

function bounded(raw:unknown,n:number){
  if(!Array.isArray(raw)||raw.length>n)throw new Error("Invalid reflection checkpoint list");
  return raw as unknown[];
}
function hash(raw:unknown){
  if(typeof raw!=="string"||!/^[a-f0-9]{64}$/.test(raw))throw new Error("Invalid reflection checkpoint digest");
  return raw;
}
function hit(raw:unknown){
  const {score}=fields(raw,"search hit");
  if(typeof score!=="number"||!Number.isSafeInteger(score)||score<1||score>160) throw new Error("Invalid reflection hit score");
  return {...sourceRef(raw),score};
}
export function projectReflectionStep(action:Record<string,unknown>,output:unknown):ReflectionProjection{
  const meta={hash:digest(output)};
  switch(action.action){
    case "read":return {...meta,kind:"read",ref:sourceRef(action)};
    case "search":return {...meta,kind:"search",hits:bounded(output,12).map(hit)};
    case "notes":return {...meta,kind:"notes",keys:bounded(output,5).map(r=>identifier(fields(r,"note").key,"note key"))};
    default:throw new Error("Unexpected reflection action");
  }
}
export function parseProjection(raw:unknown):ReflectionProjection{
  const row=fields(raw,"reflection projection"), meta={hash:hash(row.hash)};
  switch(row.kind){
    case "read":return {...meta,kind:"read",ref:sourceRef(row.ref)};
    case "search":return {...meta,kind:"search",hits:bounded(row.hits,12).map(hit)};
    case "notes":return {...meta,kind:"notes",keys:bounded(row.keys,5).map(k=>identifier(k,"note key"))};
    default:throw new Error("Invalid reflection projection");
  }
}
export function parseReflectionCheckpoint(raw:unknown):ReflectionCheckpoint{
  const row=fields(raw,"reflection checkpoint");
  if(row.v!==1)throw new Error("Unknown reflection checkpoint version");
  const key=identifier(row.key,"reflection job");
  const profile=identifier(row.profile,"model profile");
  return {v:1,key,resource:parseReflectionResource(row.resource,key),profile,
    modelResource:parseReflectionModelResource(row.modelResource,key,profile),binding:hash(row.binding),steps:bounded(row.steps,16).map(parseProjection)};
}
