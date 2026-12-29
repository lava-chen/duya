export type RemoteMcpTool = { name: string; description?: string; write?: true };
export type RemoteMcpAccount = {
  id: string; preset: string; label: string; auth: "oauth" | "pat";
  tools?: RemoteMcpTool[];
  githubInstallationId?: number;
  githubMode?: "read-only" | "read-write";
  state: "connected" | "unavailable" | "needs-sign-in";
};
export interface RemoteMcpPort {
  list(): Promise<{ presets: Array<{ id: string; browserLogin: boolean; readOnlyToolNames?: readonly string[] }>; accounts: RemoteMcpAccount[] }>;
  connect(input: { preset: string; label: string; token?: string }): Promise<void>;
  reconnect(id: string, replacementToken?: string): Promise<void>;
  setGitHubMode?(id: string, mode: "read-only" | "read-write"): Promise<void>;
  disconnect(id: string): Promise<void>;
}
