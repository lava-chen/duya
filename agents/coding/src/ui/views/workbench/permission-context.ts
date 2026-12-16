import { createContext } from "react";

export interface CodingPermissionHostPort {
  readonly pluginService?: (operation: string, payload?: unknown) => Promise<unknown>;
  readonly workspace?: string | null;
}

export const CodingPermissionHostContext = createContext<CodingPermissionHostPort | undefined>(undefined);
