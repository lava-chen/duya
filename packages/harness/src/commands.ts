/** Browser-safe command discovery contract shared by agents and clients. */
export interface AgentCommandDescriptor {
  name: string;
  description: string;
  aliases?: string[];
  argument?: string;
  required?: boolean;
}

export const AGENT_COMMANDS_ENTRY = "common.commands";
export const AGENT_COMMAND_RESULT_ENTRY = "common.command_result";
export const AGENT_COMMAND_COMPLETED_EVENT = "common.command_completed";
export const AGENT_COMMAND_MESSAGE = "agent_command";

const commandName = /^[a-z][a-z-]*$/;

/** Reject malformed or ambiguous catalogs at the trust boundary. */
export function parseAgentCommands(value: unknown): AgentCommandDescriptor[] {
  if (!Array.isArray(value)) throw new Error("Invalid agent command catalog");
  const names = new Set<string>();
  return value.map((item: unknown) => {
    if (!item || typeof item !== "object") throw new Error("Invalid agent command");
    const c = item as Record<string, unknown>;
    if (typeof c.name !== "string" || !commandName.test(c.name) || typeof c.description !== "string" ||
      (c.argument !== undefined && typeof c.argument !== "string") ||
      (c.required !== undefined && typeof c.required !== "boolean") ||
      (c.required === true && !c.argument) ||
      (c.aliases !== undefined && (!Array.isArray(c.aliases) || c.aliases.some((a: unknown) => typeof a !== "string" || !commandName.test(a))))) {
      throw new Error("Invalid agent command descriptor");
    }
    const aliases = c.aliases as string[] | undefined;
    for (const name of [c.name, ...(aliases ?? [])]) {
      if (names.has(name)) throw new Error(`Duplicate agent command: ${name}`);
      names.add(name);
    }
    return {
      name: c.name, description: c.description,
      ...(aliases ? { aliases: [...aliases] } : {}),
      ...(c.argument !== undefined ? { argument: c.argument } : {}),
      ...(c.required !== undefined ? { required: c.required } : {}),
    };
  });
}

export function validateCommandArgument(command: AgentCommandDescriptor, argument: string): void {
  if ((!command.argument && argument.trim()) || (command.required && !argument.trim())) {
    throw new Error(`Usage: /${command.name}${command.argument ? ` ${command.argument}` : ""}`);
  }
}
