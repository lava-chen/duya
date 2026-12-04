import { AGENT_COMMANDS_ENTRY, AGENT_COMMAND_MESSAGE, parseAgentCommands, validateCommandArgument, type AgentCommandDescriptor } from "../protocol.js";
import type { SessionProjection } from "./projection.js";
import type { OpenSessionHandle } from "@duya/plugin/session";

/** The latest catalog replaces the entire previous catalog, including on removal. */
export function getAgentCommands(projection: Pick<SessionProjection, "entries">): AgentCommandDescriptor[] {
  const entry = [...projection.entries].reverse().find((e) => e.kind === AGENT_COMMANDS_ENTRY);
  if (!entry?.data || typeof entry.data !== "object" || Array.isArray(entry.data)) return [];
  try {
    return parseAgentCommands(entry.data.commands);
  } catch {
    return [];
  }
}

export async function sendAgentCommand(session: Pick<OpenSessionHandle, "store" | "send">, name: string, argument = "") {
  const command = getAgentCommands(session.store.getSnapshot()).find((c) => c.name === name || c.aliases?.includes(name));
  if (!command) throw new Error(`Unknown agent command: /${name}`);
  if (command.clientAction) throw new Error(`/${command.name} must be handled by the client`);
  validateCommandArgument(command, argument);
  return session.send({ kind: AGENT_COMMAND_MESSAGE, command: command.name, argument });
}
