import type { AgentCommandDescriptor } from "@duya/plugin";
export type { AgentCommandChoice, AgentCommandDescriptor } from "@duya/plugin";
export {
  AGENT_COMMANDS_ENTRY,
  AGENT_COMMAND_COMPLETED_EVENT,
  AGENT_COMMAND_MESSAGE,
  AGENT_COMMAND_RESULT_ENTRY,
  parseAgentCommands,
  validateCommandArgument,
} from "@duya/plugin";

export const CODING_SELECT_MODEL_COMMAND = "select-model";
export const CODING_MODEL_PROFILE_ENTRY = "coding.model_profile";

/** Coding hides its model picker from the generic catalog because `/model` drives it. */
export function codingCatalogFilter(command: AgentCommandDescriptor): boolean {
  return command.name !== CODING_SELECT_MODEL_COMMAND;
}
