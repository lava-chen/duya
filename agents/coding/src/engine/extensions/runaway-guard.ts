import { createHash } from "node:crypto";
import type { ModelCompleteRequest } from "@duya/ai/schema";
import type { CodingControlState } from "../../protocol.js";
import type { HarnessExtension, RuntimeHandle, ToolExecResult } from "./types.js";

export interface RunawayGuardOptions {
  /** Repeated identical failing tool call count before injecting a corrective reminder. Default 3. */
  identicalFailureThreshold?: number;
  /** Repeated identical successful call with identical output before injecting a reminder. Default 4. */
  identicalNoProgressThreshold?: number;
  /** Consecutive tool errors across any tool before injecting a reminder. Default 5. */
  consecutiveErrorThreshold?: number;
}

interface TurnGuardState {
  turnId: string | null;
  lastCallKey: string | null;
  lastOutcomeKey: string | null;
  sameCallStreak: number;
  sameFailureStreak: number;
  consecutiveErrors: number;
  pendingReminder: string | null;
  pendingStreakKey: string | null;
  remindedKey: string | null;
}

const MAX_FINGERPRINT_CHARS = 512;

function freshState(turnId: string | null): TurnGuardState {
  return {
    turnId,
    lastCallKey: null,
    lastOutcomeKey: null,
    sameCallStreak: 0,
    sameFailureStreak: 0,
    consecutiveErrors: 0,
    pendingReminder: null,
    pendingStreakKey: null,
    remindedKey: null,
  };
}

function canonicalJson(value: unknown): string {
  try {
    return (
      JSON.stringify(value, (_key, part: unknown) => {
        if (!part || typeof part !== "object" || Array.isArray(part)) return part;
        const record = part as Record<string, unknown>;
        return Object.fromEntries(
          Object.keys(record)
            .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
            .map((key) => [key, record[key]]),
        );
      }) ?? ""
    );
  } catch {
    return String(value);
  }
}

function hashShort(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function outcomeSample(res: ToolExecResult): string {
  if (!res.ok) {
    const err = res.error ?? "failed";
    const out = typeof res.output === "string" ? res.output : canonicalJson(res.output);
    return `${err}\n${out}`.slice(0, MAX_FINGERPRINT_CHARS);
  }
  const out = typeof res.output === "string" ? res.output : canonicalJson(res.output);
  return out.slice(0, MAX_FINGERPRINT_CHARS);
}

function lookupToolInput(rt: RuntimeHandle<CodingControlState>, toolCallId: string): unknown {
  const pending = rt.state.pendingToolCalls?.find((call) => call.toolCallId === toolCallId);
  if (pending) return pending.input;
  for (let i = rt.entries.length - 1; i >= 0; i--) {
    const entry = rt.entries[i];
    if (entry?.kind !== "conversation.assistant_turn") continue;
    const data = entry.data as { content?: unknown } | null;
    if (!Array.isArray(data?.content)) continue;
    for (const block of data.content) {
      if (
        block &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "tool_use" &&
        (block as { id?: unknown }).id === toolCallId
      ) {
        return (block as { input?: unknown }).input;
      }
    }
  }
  return undefined;
}

function appendGuardReminder(req: ModelCompleteRequest, reminder: string): ModelCompleteRequest {
  const messages = [...req.messages];
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role === "user") {
      messages[i] = {
        ...msg,
        content: [...msg.content, { type: "text", text: reminder }],
      };
      return { ...req, messages };
    }
  }
  messages.push({
    role: "user",
    content: [{ type: "text", text: reminder }],
  });
  return { ...req, messages };
}

/**
 * Pure turn-local runaway guard extension. Tracks repeated failing or no-progress
 * tool invocations and injects a single request-only `<runtime-guard>` reminder
 * per streak without mutating persisted DAG entries.
 */
export function createRunawayGuardExtension(
  options: RunawayGuardOptions = {},
): HarnessExtension<CodingControlState> {
  const identicalFailureThreshold = Math.max(2, options.identicalFailureThreshold ?? 3);
  const identicalNoProgressThreshold = Math.max(2, options.identicalNoProgressThreshold ?? 4);
  const consecutiveErrorThreshold = Math.max(2, options.consecutiveErrorThreshold ?? 5);

  const states = new WeakMap<RuntimeHandle<CodingControlState>, TurnGuardState>();

  const stateFor = (rt: RuntimeHandle<CodingControlState>): TurnGuardState => {
    const turnId = rt.state.activeTurnId ?? null;
    const existing = states.get(rt);
    if (existing && existing.turnId === turnId) return existing;
    const created = freshState(turnId);
    states.set(rt, created);
    return created;
  };

  return {
    name: "runaway-guard",
    order: 900,
    hooks: {
      async afterToolResult(res, rt) {
        const state = stateFor(rt);
        const input = lookupToolInput(rt, res.toolCallId);
        const callKey = `${res.toolName}:${hashShort(canonicalJson(input ?? null))}`;
        const outcomeKey = hashShort(outcomeSample(res));

        if (!res.ok) {
          state.consecutiveErrors += 1;
          state.sameCallStreak = 0;
          if (state.lastCallKey === callKey && state.lastOutcomeKey === outcomeKey) {
            state.sameFailureStreak += 1;
          } else {
            state.sameFailureStreak = 1;
          }
        } else {
          state.consecutiveErrors = 0;
          state.sameFailureStreak = 0;
          if (state.lastCallKey === callKey && state.lastOutcomeKey === outcomeKey) {
            state.sameCallStreak += 1;
          } else {
            state.sameCallStreak = 1;
          }
        }

        state.lastCallKey = callKey;
        state.lastOutcomeKey = outcomeKey;

        let streakKey: string | null = null;
        let reminder: string | null = null;

        if (!res.ok && state.sameFailureStreak >= identicalFailureThreshold) {
          streakKey = `same_failure:${callKey}:${outcomeKey}`;
          reminder =
            `<runtime-guard>\n` +
            `Tool "${res.toolName}" has failed ${state.sameFailureStreak} consecutive times with the same inputs and error. ` +
            `Stop retrying the identical call. Inspect the error message carefully, verify preconditions, or change your approach.\n` +
            `</runtime-guard>`;
        } else if (res.ok && state.sameCallStreak >= identicalNoProgressThreshold) {
          streakKey = `no_progress:${callKey}:${outcomeKey}`;
          reminder =
            `<runtime-guard>\n` +
            `Tool "${res.toolName}" has returned the exact same output ${state.sameCallStreak} consecutive times with identical inputs. ` +
            `You appear to be polling or repeating without progress. Move on, broaden your inspection, or report what is blocking progress.\n` +
            `</runtime-guard>`;
        } else if (!res.ok && state.consecutiveErrors >= consecutiveErrorThreshold) {
          streakKey = `consecutive_errors:${state.turnId ?? "none"}`;
          reminder =
            `<runtime-guard>\n` +
            `The last ${state.consecutiveErrors} tool calls all returned errors. ` +
            `Pause and reconsider your assumptions or verify the current workspace state before issuing another tool call.\n` +
            `</runtime-guard>`;
        }

        if (streakKey && reminder && state.remindedKey !== streakKey && state.pendingStreakKey !== streakKey) {
          state.pendingReminder = reminder;
          state.pendingStreakKey = streakKey;
        }
        return res;
      },

      async beforeModelCall(req, rt) {
        const state = stateFor(rt);
        if (!state.pendingReminder) return req;
        const reminder = state.pendingReminder;
        state.remindedKey = state.pendingStreakKey;
        state.pendingReminder = null;
        state.pendingStreakKey = null;
        return appendGuardReminder(req, reminder);
      },
    },
  };
}
