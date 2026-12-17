import { AGENT_COMMANDS_ENTRY, AGENT_COMMAND_RESULT_ENTRY, AGENT_COMMAND_MESSAGE, CODING_MODEL_PROFILE_ENTRY, CODING_SELECT_MODEL_COMMAND, CODING_PROTOCOL_ID, parseAgentCommands, validateCommandArgument, type AgentCommandDescriptor } from "../protocol.js";
import type { SessionProjection } from "./projection.js";
import type { OpenSessionHandle } from "@duya/plugin/session";

/** The latest catalog replaces the entire previous catalog, including on removal. */
export function getAgentCommands(projection: Pick<SessionProjection, "entries">): AgentCommandDescriptor[] {
  const entry = [...projection.entries].reverse().find((e) => e.kind === AGENT_COMMANDS_ENTRY);
  if (!entry?.data || typeof entry.data !== "object" || Array.isArray(entry.data)) return [];
  try {
    return parseAgentCommands(entry.data.commands).filter(command => command.name !== CODING_SELECT_MODEL_COMMAND);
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
export function getReasoningEffort(
  projection: Pick<SessionProjection, "entries"> & { actor?: { metadata?: unknown } | null },
): string {
  for (let i = projection.entries.length - 1; i >= 0; i--) {
    const entry = projection.entries[i];
    if (!entry?.data || typeof entry.data !== "object" || Array.isArray(entry.data)) continue;
    if (entry.kind === CODING_MODEL_PROFILE_ENTRY && entry.data.reasoningReset === true) return "default";
    if (entry.kind !== AGENT_COMMAND_RESULT_ENTRY) continue;
    const { command, ok, text } = entry.data;
    if (command !== "effort" || ok !== true || typeof text !== "string") continue;
    const match = /^Reasoning effort:\s*(default|low|medium|high|xhigh)\b/i.exec(text);
    if (match) return match[1]!.toLowerCase();
  }
  const meta = projection.actor?.metadata;
  if (meta && typeof meta === "object" && !Array.isArray(meta)) {
    const effort = (meta as Record<string, unknown>).reasoningEffort;
    if (typeof effort === "string" && /^(low|medium|high|xhigh)$/i.test(effort)) {
      return effort.toLowerCase();
    }
  }
  return "default";
}

export function getSessionModelProfile(
  projection: Pick<SessionProjection, "entries"> & { actor?: { metadata?: unknown } | null },
): string | undefined {
  for (let i = projection.entries.length - 1; i >= 0; i--) {
    const entry = projection.entries[i];
    if (!entry?.data || typeof entry.data !== "object" || Array.isArray(entry.data)) continue;
    if (entry.kind === CODING_MODEL_PROFILE_ENTRY && typeof entry.data.profileId === "string") return entry.data.profileId;
    if (entry.kind === "conversation.assistant_turn" && typeof entry.data.modelProfile === "string") return entry.data.modelProfile;
  }
  const meta = projection.actor?.metadata;
  if (meta && typeof meta === "object" && !Array.isArray(meta)) {
    const profile = (meta as Record<string, unknown>).modelProfile;
    if (typeof profile === "string" && profile.trim().length > 0) {
      return profile;
    }
  }
  return undefined;
}

/** Wait for the exact command, not an optimistic picker update or an older result. */
export async function selectSessionModelProfile(
  session: Pick<OpenSessionHandle, "actorId" | "protocol" | "store" | "send">,
  profileId: string,
  timeoutMs = 8_000,
  composedProtocol?: string,
): Promise<void> {
  // Fresh Coding actors advertise their commands only on first activation.
  // A caller with a known Coding-composed protocol may select before first activation.
  if (session.protocol !== CODING_PROTOCOL_ID && (!composedProtocol || session.protocol !== composedProtocol)) {
    throw new Error("This session does not support switching model profiles");
  }
  await confirmSessionCommand(session, CODING_SELECT_MODEL_COMMAND, profileId, timeoutMs);
}

export async function setSessionReasoningEffort(
  session: Pick<OpenSessionHandle, "actorId" | "protocol" | "store" | "send">,
  effort: "default" | "low" | "medium" | "high" | "xhigh",
  timeoutMs = 8_000,
): Promise<void> {
  if (session.protocol !== CODING_PROTOCOL_ID) throw new Error("This session does not support thinking-level changes");
  await confirmSessionCommand(session, "effort", effort, timeoutMs);
}

async function confirmSessionCommand(
  session: Pick<OpenSessionHandle, "actorId" | "store" | "send">,
  command: string,
  argument: string,
  timeoutMs: number,
) {
  const { seq } = await session.send({ kind: AGENT_COMMAND_MESSAGE, command, argument });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error("Model settings were not confirmed. Check the session before sending another message."));
    }, timeoutMs);
    const check = () => {
      const entry = session.store.getSnapshot().entries.find(e =>
        e.actor_id === session.actorId && e.kind === AGENT_COMMAND_RESULT_ENTRY && e.data && typeof e.data === "object" &&
        !Array.isArray(e.data) && e.data.command === command && e.data.channelSeq === seq);
      if (!entry?.data || typeof entry.data !== "object" || Array.isArray(entry.data)) return;
      clearTimeout(timer);
      unsubscribe();
      if (entry.data.ok === true) resolve();
      else reject(new Error(typeof entry.data.text === "string" ? entry.data.text : "Model setting rejected"));
    };
    const unsubscribe = session.store.subscribe(check);
    check();
  });
}
