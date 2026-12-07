import crypto from "node:crypto";
import type { ContentBlock } from "@duya/ai/schema";
import type { JsonValue } from "@duya-ai/protocol";

export function createTurnId(): string {
  return `turn_${crypto.randomUUID()}`;
}

export function parseConversationUserContent(payload: JsonValue): ContentBlock[] {
  if (typeof payload === "string") {
    return [{ type: "text", text: payload }];
  }
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const rec = payload as Record<string, unknown>;
    if (Array.isArray(rec.content)) {
      return rec.content as ContentBlock[];
    }
    if (typeof rec.text === "string") {
      return [{ type: "text", text: rec.text }];
    }
  }
  return [{ type: "text", text: JSON.stringify(payload ?? "") }];
}

export interface SteerTurnValidation {
  valid: boolean;
  expectedTurnId?: string;
}

/**
 * Validates optional `steer.expectedTurnId` against the currently active turn.
 * If `expectedTurnId` is omitted, the steer is always accepted.
 */
export function validateSteerTurn(
  payload: JsonValue,
  activeTurnId: string | null,
): SteerTurnValidation {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { valid: true };
  }
  const expected = (payload as Record<string, unknown>).expectedTurnId;
  if (typeof expected !== "string" || expected.length === 0) {
    return { valid: true };
  }
  if (activeTurnId === null || expected !== activeTurnId) {
    return { valid: false, expectedTurnId: expected };
  }
  return { valid: true, expectedTurnId: expected };
}
