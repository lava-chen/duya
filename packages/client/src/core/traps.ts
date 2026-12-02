import type { KernelClient } from "@duya/client-sdk/ws";
import type { JsonValue, TrapStatus } from "@duya/protocol";

function makeKey(prefix: string, trapId: string): string {
  const rand =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}:${trapId}:${rand}`;
}

export async function approveTrap(
  client: KernelClient,
  trapId: string,
  opts: { payload?: JsonValue | null; idempotencyKey?: string } = {},
): Promise<{ trap_status: TrapStatus }> {
  return client.traps.resolve({
    trap_id: trapId,
    decision: "approve",
    payload: opts.payload ?? null,
    idempotency_key: opts.idempotencyKey ?? makeKey("trap-approve", trapId),
  });
}

export async function denyTrap(
  client: KernelClient,
  trapId: string,
  opts: { payload?: JsonValue | null; idempotencyKey?: string } = {},
): Promise<{ trap_status: TrapStatus }> {
  return client.traps.resolve({
    trap_id: trapId,
    decision: "deny",
    payload: opts.payload ?? null,
    idempotency_key: opts.idempotencyKey ?? makeKey("trap-deny", trapId),
  });
}
