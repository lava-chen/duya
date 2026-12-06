import { digest, identifier } from "../model.mts";
export type MemoryScope =
  | {kind:"user"; owner:string}
  | {kind:"agent"; owner:string; agent:string}
  | {kind:"workspace"; owner:string; workspace:string}
  | {kind:"project"; owner:string; project:string};
/** Never use model-provided scope strings as paths or grant selectors. */
export function scopedStoreId(scope:MemoryScope):string {
  const owner=identifier(scope.owner,"scope owner");
  switch(scope.kind){
    case "user":return "scope_"+digest(["user",owner]);
    case "agent":return "scope_"+digest(["agent",owner,identifier(scope.agent,"agent scope")]);
    case "workspace":return "scope_"+digest(["workspace",owner,identifier(scope.workspace,"workspace scope")]);
    case "project":return "scope_"+digest(["project",owner,identifier(scope.project,"project scope")]);
    default:throw new Error("Unknown memory scope");
  }
}
