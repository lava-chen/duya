export type RemoteMcpWriteMode = "read-only" | "read-write";
export type RemoteMcpTool = { name: string; description?: string; write?: true };
export type RemoteMcpAccount = {
  id: string; preset: string; label: string; auth: "oauth" | "pat";
  tools?: RemoteMcpTool[];
  writeMode?: RemoteMcpWriteMode;
  state: "connected" | "unavailable" | "needs-sign-in";
};
export interface RemoteMcpPort {
  list(refreshPreset?: string): Promise<{ presets: Array<{ id: string; name?: string; browserLogin: boolean; readOnlyToolNames?: readonly string[] }>; accounts: RemoteMcpAccount[] }>;
  connect(input: { preset: string; label: string; token?: string }): Promise<void>;
  reconnect(id: string, replacementToken?: string): Promise<void>;
  manageRepositories?(): Promise<void>;
  setWriteMode?(id: string, mode: RemoteMcpWriteMode): Promise<void>;
  disconnect(id: string): Promise<void>;
}
