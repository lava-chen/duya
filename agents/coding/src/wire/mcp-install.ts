export const CODING_MCP_INSTALL_KIND = "coding.mcp.install";
export const CODING_MCP_INSTALL_TOOL = "request_mcp_install";

export type McpInstallProposal = {
  id: string; transport: { kind: "http"; url: string } | { kind: "stdio"; command: string; args: string[] };
};

function text(value: unknown, max: number, empty = false): value is string {
  return typeof value === "string" && value.length <= max
    && (empty || value.trim().length > 0) && !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value);
}

export function parseMcpInstallProposal(value: unknown): McpInstallProposal | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const input = value as Record<string, unknown>;
  if (typeof input.id !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(input.id)) return;
  if (!input.transport || typeof input.transport !== "object" || Array.isArray(input.transport)) return;
  const transport = input.transport as Record<string, unknown>;
  if (transport.kind === "http" && text(transport.url, 256)) {
    try {
      const url = new URL(transport.url);
      if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return;
      return { id: input.id, transport: { kind: "http", url: url.href } };
    } catch { return; }
  }
  if (transport.kind === "stdio" && text(transport.command, 512) && !transport.command.startsWith("-")
    && Array.isArray(transport.args) && transport.args.length <= 64 && transport.args.every(arg => text(arg, 4096, true))) {
    if (JSON.stringify([transport.command, ...transport.args]).length > 320) return;
    return { id: input.id, transport: { kind: "stdio", command: transport.command, args: [...transport.args] } };
  }
}
