import type { HarnessConnection, InvokeOptions, InvokeResult } from "./index.js";
import type { MemoryBinding, MemoryErrorCode, MemoryInputs } from "./memory-contract.js";
import type { JsonValue } from "@duya-ai/protocol";

export interface DiscoveredMemoryBinding extends MemoryBinding {
  /** Opaque adapter route, unique across contract slots. */
  binding_id: string;
  /** Kernel resource chosen by the trusted Host. */
  resource: string;
}
export interface MemoryToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}
export class MemoryAdapterError extends Error {
  readonly code: MemoryErrorCode;
  constructor(code: MemoryErrorCode, message?: string, options?: ErrorOptions);
}
export interface MemoryAdapter {
  /** Discovery reads live grants and returns only bindings exposed by authorized Providers. */
  discover(): Promise<DiscoveredMemoryBinding[]>;
  bindings(): DiscoveredMemoryBinding[];
  route<K extends Exclude<keyof MemoryInputs, "bindings">>(action: K,
    input: Omit<MemoryInputs[K], "binding_id"> & { binding_id?: string }):
    { slot: string; resource: string; action: K; args: JsonValue };
  invoke<K extends Exclude<keyof MemoryInputs, "bindings">>(action: K,
    input: Omit<MemoryInputs[K], "binding_id"> & { binding_id?: string }, options?: InvokeOptions): Promise<InvokeResult>;
  startup(input?: { binding_id?: string; max_bytes?: number }, options?: InvokeOptions): Promise<InvokeResult>;
  tools(): MemoryToolDefinition[];
}
export function createMemoryAdapter(connection: Pick<HarnessConnection, "contracts" | "actors">,
  options?: { timeoutMs?: number }): MemoryAdapter;
