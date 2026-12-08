import {createContext} from "react";
import type {MentionSource} from "@duya/plugin/session";
export {codingWorkspaceSources} from "../../presentation/mention-inventory.js";
export const CodingMentionSources = createContext<(actorId: string | null)=>readonly MentionSource[]>(()=>[]);

export const CodingMcpServices=createContext<{
  list?:()=>Promise<readonly import("@duya/ui").HostMcpService[]>;
  manage?:()=>void;
} | undefined>(undefined);
