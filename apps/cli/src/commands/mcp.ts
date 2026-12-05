import { CODING_MCP_INSTALL_KIND, CODING_MCP_INSTALL_TOOL, parseMcpInstallProposal } from "@duya/agent-coding/mcp-install";
import { codingAgentManifest } from "@duya/agent-coding/registration";
import type { LocalHostHandle } from "@duya/client/host";
import type { TuiHostInteraction } from "../tui/extensions/types.js";
import { installUserMcp, listUserMcp, testUserMcp, updateUserMcp } from "@duya/client/host";

const help = [
  "  duya mcp list [--json]",
  "  duya mcp add <id> --url <https-url> [--allow-loopback] [--disabled]",
  "  duya mcp add <id> [--cwd <absolute-directory>] [--disabled] -- <command> [args...]",
  "  duya mcp <test|enable|disable|remove> <id>",
  "",
  "MCP changes apply on the next local host start. Test connects and lists tools; it does not invoke them.",
].join("\n");

export async function runMcpCommand(dataDir: string, argv: string[], write: (text: string) => void = text => { process.stdout.write(text); }): Promise<void> {
  const [action = "list", ...tail] = argv;
  if (action === "help" || action === "--help" || action === "-h") { write(help + "\n"); return; }
  if (action === "list") {
    if (tail.some(x => x !== "--json") || tail.length > 1) throw new Error(help);
    const list = listUserMcp(dataDir);
    if (tail[0] === "--json") write(JSON.stringify(list) + "\n");
    else write(list.length ? list.map(x => [x.id, x.transport, x.enabled ? "enabled" : "disabled"].join("\t")).join("\n") + "\n" : "No user MCP servers configured.\n");
    return;
  }
  const [id, ...flags] = tail;
  if (!id) throw new Error(help);
  if (action === "add") {
    const divider = flags.indexOf("--");
    const options = divider === -1 ? flags : flags.slice(0, divider);
    const [command, ...args] = divider === -1 ? [] : flags.slice(divider + 1);
    let url: string | undefined;
    let cwd: string | undefined;
    let allowLoopback = false;
    let enabled = true;
    for (let i = 0; i < options.length; i++) {
      switch (options[i]) {
        case "--url": if (url !== undefined || !options[i + 1] || options[i + 1]!.startsWith("--")) throw new Error(help); url = options[++i]; break;
        case "--cwd": if (cwd !== undefined || !options[i + 1] || options[i + 1]!.startsWith("--")) throw new Error(help); cwd = options[++i]; break;
        case "--allow-loopback": allowLoopback = true; break;
        case "--disabled": enabled = false; break;
        default: throw new Error(help);
      }
    }
    if (divider !== -1 && (!command || url !== undefined || allowLoopback)) throw new Error(help);
    if (divider === -1 && (!url || cwd !== undefined)) throw new Error(help);
    installUserMcp(dataDir, { id, enabled, transport: command
      ? { kind: "stdio", command, args, cwd }
      : { kind: "http", url: url!, allowLoopback },
    });
    write("Added " + id + (enabled ? ". Test the connection with duya mcp test " + id + ".\n" : " (disabled).\n"));
    return;
  }
  if (flags.length) throw new Error(help);
  if (action === "test") {
    const checked = await testUserMcp(dataDir, id);
    write(checked.id + " connected. " + checked.toolCount + " tool(s) discovered.\n");
    return;
  }
  if (action === "enable" || action === "disable" || action === "remove") {
    updateUserMcp(dataDir, id, action);
    write(id + ": " + action + "d. Takes effect on the next local host start.\n");
    return;
  }
  throw new Error(help);
}


/** The terminal user authorizes the exact pending proposal; an Agent cannot call this binding. */
export function bindCliMcpInstallInteraction(host: Pick<LocalHostHandle, "dataDir" | "refreshUserMcp">): TuiHostInteraction {
  return async (session, pending, userInput) => {
    if (pending.uiKind !== CODING_MCP_INSTALL_KIND) return undefined;
    const state = session.store.getSnapshot();
    const active = state.pendingInteraction;
    if (state.protocol !== codingAgentManifest.protocol.id
      || active?.uiKind !== CODING_MCP_INSTALL_KIND
      || active.id !== pending.id || active.toolName !== CODING_MCP_INSTALL_TOOL
      || active.toolCallId !== pending.toolCallId || active.assistantEntryId !== pending.assistantEntryId) {
      throw new Error("This MCP request is no longer active.");
    }
    if (userInput === "SKIP") return { value: { status: "declined" }, cancelled: true, notice: "MCP installation declined." };
    if (userInput !== "INSTALL") throw new Error("Type INSTALL to approve this user-level MCP configuration, or SKIP to decline.");
    const spec = parseMcpInstallProposal(active.payload);
    const displayed = parseMcpInstallProposal(pending.payload);
    if (!spec || !displayed) throw new Error("The MCP request is invalid.");
    if (JSON.stringify(spec) !== JSON.stringify(displayed)) {
      throw new Error("The MCP request changed. Review the new proposal before approving.");
    }
    const installed = installUserMcp(host.dataDir, spec);
    const mounted = await host.refreshUserMcp?.(installed.id).catch(() => false) ?? false;
    return {
      value: { status: mounted ? "mounted" : "configured", id: installed.id, scope: "user" },
      notice: mounted ? "MCP mounted. Existing tool permissions still apply."
        : "MCP saved, not mounted. Test the saved server or restart its local host.",
    };
  };
}
