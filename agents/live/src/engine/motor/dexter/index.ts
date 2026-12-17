/**
 * Dexter VLM motor strategy & loopback endpoint policy (Live Harness owned).
 *
 * The native Desktop Provider remains strictly mechanism-only; model selection,
 * prompt/target policy, and loopback enforcement live here in the Live Harness.
 */

export interface DexterModelPolicy {
  readonly modelId: string;
  readonly baseUrl: string;
  readonly minConfidence: number;
  readonly maxStepsPerTask: number;
}

export const DEFAULT_DEXTER_URL = "http://127.0.0.1:8765";

export function isLoopbackHttpUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:") return false;
  return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]";
}

export function createDexterEndpointConfig(options: {
  baseUrl?: string;
  modelId?: string;
  minConfidence?: number;
  maxStepsPerTask?: number;
} = {}): DexterModelPolicy {
  const baseUrl = options.baseUrl ?? DEFAULT_DEXTER_URL;
  if (!isLoopbackHttpUrl(baseUrl)) {
    throw new Error(`Dexter endpoint must use loopback HTTP (127.0.0.1/localhost), got: ${baseUrl}`);
  }
  return {
    modelId: options.modelId ?? "dexter-local",
    baseUrl: baseUrl.replace(/\/$/, ""),
    minConfidence: options.minConfidence ?? 0.75,
    maxStepsPerTask: options.maxStepsPerTask ?? 8,
  };
}
