import { AGENT_COMMANDS_ENTRY, AGENT_COMMAND_RESULT_ENTRY, AGENT_COMMAND_MESSAGE, parseAgentCommands, validateCommandArgument, type AgentCommandDescriptor } from "../protocol.js";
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


/** Read the last confirmed effort from the same durable result in every client. */
export function getReasoningEffort(projection: Pick<SessionProjection, "entries">): string {
  for (let i = projection.entries.length - 1; i >= 0; i--) {
    const entry = projection.entries[i];
    if (entry?.kind !== AGENT_COMMAND_RESULT_ENTRY || !entry.data || typeof entry.data !== "object" || Array.isArray(entry.data)) continue;
    const { command, ok, text } = entry.data;
    if (command !== "effort" || ok !== true || typeof text !== "string") continue;
    const match = /^Reasoning effort:\s*(default|low|medium|high|xhigh)\b/i.exec(text);
    if (match) return match[1]!.toLowerCase();
  }
  return "default";
}
