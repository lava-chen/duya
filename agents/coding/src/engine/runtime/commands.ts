import type { ChannelMessage, JsonValue, StateEntryRecord } from "@duya-ai/protocol";
import { AGENT_COMMANDS_ENTRY, AGENT_COMMAND_RESULT_ENTRY, AGENT_COMMAND_COMPLETED_EVENT, AGENT_COMMAND_MESSAGE, parseAgentCommands, validateCommandArgument } from "../../wire/commands.js";
import { isCancelledError, type AgentCommand, type DraftEntryInput, type RuntimeHandle } from "../extensions/types.js";
import type { CommonControlState } from "../../protocol.js";

export function pendingCommandsEntry<T extends CommonControlState>(
  entries: ReadonlyArray<StateEntryRecord>,
  commands: AgentCommand<T>[],
): DraftEntryInput | null {
  const descriptors = parseAgentCommands(commands.filter(command => !command.internal));
  const previous = [...entries].reverse().find((e) => e.kind === AGENT_COMMANDS_ENTRY);
  const data = { kind: AGENT_COMMANDS_ENTRY, commands: descriptors };
  if (previous?.data && typeof previous.data === "object" && !Array.isArray(previous.data)) {
    try {
      if (JSON.stringify(parseAgentCommands(previous.data.commands)) === JSON.stringify(descriptors)) return null;
    } catch {
      // Replace catalogs written by incompatible harness versions.
    }
  }
  return { kind: AGENT_COMMANDS_ENTRY, data };
}

export async function publishCommands<T extends CommonControlState>(rt: RuntimeHandle<T>, commands: AgentCommand<T>[]): Promise<void> {
  const entry = pendingCommandsEntry(rt.entries, commands);
  if (!entry) return;
  await rt.commit({ appendEntries: [entry] });
}

/** Commands are handled by the harness, never interpreted as model input. */
export async function dispatchCommand<T extends CommonControlState>(msg: ChannelMessage, rt: RuntimeHandle<T>, commands: AgentCommand<T>[]): Promise<boolean> {
  if (!msg.payload || typeof msg.payload !== "object" || Array.isArray(msg.payload) || msg.payload.kind !== AGENT_COMMAND_MESSAGE) return false;
  const payload = msg.payload;
  const name = typeof payload.command === "string" ? payload.command : "";
  let text: string;
  let ok = false;
  try {
    const command = commands.find((c) => c.name === name || c.aliases?.includes(name));
    if (!command) throw new Error(`Unknown agent command: /${name}`);
    if (!command.execute) throw new Error(`/${command.name} must be handled by the client`);
    if (typeof payload.argument !== "string") throw new Error("Invalid command argument");
    validateCommandArgument(command, payload.argument);
    if (rt.state.phase !== "idle") throw new Error(`/${command.name} requires an idle agent`);
    text = (await command.execute(payload.argument, rt, msg)) ?? `/${command.name} completed`;
    ok = true;
  } catch (err) {
    if (isCancelledError(err)) rt.kernel.resetAbortSignal();
    text = err instanceof Error ? err.message : "Agent command failed";
  }
  await rt.commit({
    appendEntries: [{ kind: AGENT_COMMAND_RESULT_ENTRY, data: { kind: AGENT_COMMAND_RESULT_ENTRY, command: name, channelSeq: msg.seq, ok, text } as JsonValue }],
    ackedSeqs: [msg.seq],
    events: [{ event_type: AGENT_COMMAND_COMPLETED_EVENT, payload: { command: name, phase: rt.state.phase, ok } }],
  });
  return true;
}
