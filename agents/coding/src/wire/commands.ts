export interface AgentCommandChoice {
  value: string;
  description: string;
}

/** Browser-safe command discovery contract shared by agents and clients. */
export interface AgentCommandDescriptor {
  name: string;
  description: string;
  aliases?: string[];
  argument?: string;
  required?: boolean;
  choices?: AgentCommandChoice[];
  /** A client action runs only in clients that explicitly bind its identifier. */
  clientAction?: string;
}

export const AGENT_COMMANDS_ENTRY = "common.commands";
export const AGENT_COMMAND_RESULT_ENTRY = "common.command_result";
export const AGENT_COMMAND_COMPLETED_EVENT = "common.command_completed";
export const AGENT_COMMAND_MESSAGE = "agent_command";
export const CODING_SELECT_MODEL_COMMAND = "select-model";
export const CODING_MODEL_PROFILE_ENTRY = "coding.model_profile";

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
      (c.clientAction !== undefined && (typeof c.clientAction !== "string" || !commandName.test(c.clientAction))) ||
      (c.aliases !== undefined && (!Array.isArray(c.aliases) || c.aliases.some((a: unknown) => typeof a !== "string" || !commandName.test(a))))) {
      throw new Error("Invalid agent command descriptor");
    }
    const aliases = c.aliases as string[] | undefined;
    for (const name of [c.name, ...(aliases ?? [])]) {
      if (names.has(name)) throw new Error(`Duplicate agent command: ${name}`);
      names.add(name);
    }
    let choices: AgentCommandChoice[] | undefined;
    if (c.choices !== undefined) {
      if (!c.argument || !Array.isArray(c.choices) || c.choices.length === 0) {
        throw new Error("Invalid agent command choices");
      }
      const values = new Set<string>();
      choices = c.choices.map((item: unknown) => {
        if (!item || typeof item !== "object" ||
          !("value" in item) || typeof item.value !== "string" || !commandName.test(item.value) ||
          !("description" in item) || typeof item.description !== "string" || values.has(item.value)) {
          throw new Error("Invalid agent command choice");
        }
        values.add(item.value);
        return { value: item.value, description: item.description };
      });
    }
    return {
      name: c.name, description: c.description,
      ...(aliases ? { aliases: [...aliases] } : {}),
      ...(c.argument !== undefined ? { argument: c.argument } : {}),
      ...(c.required !== undefined ? { required: c.required } : {}),
      ...(choices ? { choices } : {}),
      ...(c.clientAction !== undefined ? { clientAction: c.clientAction } : {}),
    };
  });
}

export function validateCommandArgument(command: AgentCommandDescriptor, argument: string): void {
  const value = argument.trim();
  if ((!command.argument && value) || (command.required && !value) ||
    (value && command.choices && !command.choices.some((choice) => choice.value === value))) {
    throw new Error(`Usage: /${command.name}${command.argument ? ` ${command.argument}` : ""}`);
  }
}
