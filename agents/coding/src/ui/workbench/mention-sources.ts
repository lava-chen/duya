import {createContext} from "react";
import type {MentionSource} from "@duya/plugin/session";
export {codingWorkspaceSources} from "../../presentation/mention-inventory.js";
export const CodingMentionSources = createContext<(actorId: string | null)=>readonly MentionSource[]>(()=>[]);

export const CodingMcpServices=createContext<{
  list?:()=>Promise<readonly import("@duya/ui").HostMcpService[]>;
  manage?:()=>void;
  prepare?:(workspace:string)=>Promise<unknown>;
  attach?:(actorId:string,server:string)=>Promise<unknown>;
} | undefined>(undefined);

/** Desktop may offer an explicitly reviewed browser excerpt for a selected draft. */
