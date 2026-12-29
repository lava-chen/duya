import type { ToolInvoker } from "../../kits/tool-invoker.js";
import type { DraftEntryInput, EphemeralEvent, ToolInvokeContext } from "../types.js";

export type { ToolDescriptor, ToolDescription } from "../../kits/tool-invoker.js";

export interface CodeModeLimits {
  timeoutMs: number;
  maxComputeMs: number;
  memoryLimitBytes: number;
  maxToolCalls: number;
  maxConcurrentCalls: number;
  maxScriptBytes: number;
  maxResultBytes: number;
  maxRpcOutputBytes: number;
  maxNestingDepth: number;
}

const KiB = 1024;
const MiB = KiB * KiB;

export const DEFAULT_CODE_MODE_LIMITS: Readonly<CodeModeLimits> = Object.freeze({
  timeoutMs: 60_000, maxComputeMs: 5_000, memoryLimitBytes: 64 * MiB, maxToolCalls: 100, maxConcurrentCalls: 8,
  maxScriptBytes: 32 * KiB, maxResultBytes: 32 * KiB, maxRpcOutputBytes: 512 * KiB, maxNestingDepth: 0,
});
const HARD_LIMITS: Readonly<CodeModeLimits> = Object.freeze({
  timeoutMs: 120_000, maxComputeMs: 30_000, memoryLimitBytes: 128 * MiB, maxToolCalls: 256, maxConcurrentCalls: 16,
  maxScriptBytes: 64 * KiB, maxResultBytes: 64 * KiB, maxRpcOutputBytes: 4 * MiB, maxNestingDepth: 0,
});

export function resolveCodeModeLimits(overrides: Partial<CodeModeLimits> = {}): CodeModeLimits | undefined {
  const resolved = { ...DEFAULT_CODE_MODE_LIMITS };
  for (const key of Object.keys(DEFAULT_CODE_MODE_LIMITS) as Array<keyof CodeModeLimits>) {
    const value = overrides[key] ?? resolved[key];
    if (key === "maxNestingDepth" ? value !== 0 :
      !Number.isSafeInteger(value) || value < 1 || value > HARD_LIMITS[key]) return undefined;
    resolved[key] = value;
  }
  return resolved;
}

export interface CodeModeStoreBridge {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown, desc?: string): Promise<{ bytes: number }>;
  list(): Promise<Array<{ key: string; bytes: number; desc?: string }>>;
}

export interface CodeModeHost {
  readonly invoker: ToolInvoker;
  readonly kernel: ToolInvokeContext["kernel"];
  readonly signal: AbortSignal;
  readonly assistantEntryId: string;
  readonly outerCallId: string;
  /** Rechecks the actual, currently visible outer tool identity (including mode). */
  isAllowed(): boolean;
  commit(entries: DraftEntryInput[]): Promise<void>;
  emit(event: EphemeralEvent): Promise<void>;
  cancelTraps(ids: readonly string[]): Promise<void>;
  /** Optional artifact spiller for return JSON exceeding `maxResultBytes`. */
  spillResult?: (json: string) => Promise<string | null>;
  /** Optional session-scoped key-value store exposed as `tools.store`. */
  readonly store?: CodeModeStoreBridge;
}

export interface CodeModeInvocation {
  readonly seq: number;
  readonly toolRef: string;
}

export interface CodeModeRun {
  readonly limits: CodeModeLimits;
  readonly host: CodeModeHost;
}

export interface CodeModeFailure {
  readonly code: string;
  readonly message: string;
  readonly line?: number;
  readonly tool_ref?: string;
}

export type CodeModeResult =
  | { ok: true; value: unknown; completed_calls: number }
  | { ok: false; error: CodeModeFailure & { completed_calls: number; logs: string[] } };
