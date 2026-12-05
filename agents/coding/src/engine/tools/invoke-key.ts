import { createHash } from "node:crypto";

/** Derive stable keys for the individual effects within a composite tool call. */
export function subcallKey(toolKey: string, action: string, args: unknown): string {
  const digest = createHash("sha256").update(JSON.stringify([action, args])).digest("hex");
  return `${toolKey}:sub:${digest}`;
}
