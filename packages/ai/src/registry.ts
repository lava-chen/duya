export type ModelProtocol = "openai" | "anthropic";

export interface ModelProfileConfig {
  id: string;
  protocol: ModelProtocol;
  upstreamModel: string;
  baseUrl?: string;
  apiKey?: string;
  inputMicrosUsdPerMTok?: number;
  outputMicrosUsdPerMTok?: number;
  contextWindow?: number;
}

export interface BuiltinModelSpec {
  contextWindow: number;
  inputMicrosUsdPerMTok: number;
  outputMicrosUsdPerMTok: number;
}

const BUILTIN_SPECS: ReadonlyArray<[prefix: string, spec: BuiltinModelSpec]> = [
  ["claude-opus-4", { contextWindow: 200_000, inputMicrosUsdPerMTok: 15_000_000, outputMicrosUsdPerMTok: 75_000_000 }],
  ["claude-sonnet-4", { contextWindow: 200_000, inputMicrosUsdPerMTok: 3_000_000, outputMicrosUsdPerMTok: 15_000_000 }],
  ["claude-3-7-sonnet", { contextWindow: 200_000, inputMicrosUsdPerMTok: 3_000_000, outputMicrosUsdPerMTok: 15_000_000 }],
  ["claude-3-5-sonnet", { contextWindow: 200_000, inputMicrosUsdPerMTok: 3_000_000, outputMicrosUsdPerMTok: 15_000_000 }],
  ["claude-3-5-haiku", { contextWindow: 200_000, inputMicrosUsdPerMTok: 800_000, outputMicrosUsdPerMTok: 4_000_000 }],
  ["gpt-4o-mini", { contextWindow: 128_000, inputMicrosUsdPerMTok: 150_000, outputMicrosUsdPerMTok: 600_000 }],
  ["gpt-4o", { contextWindow: 128_000, inputMicrosUsdPerMTok: 2_500_000, outputMicrosUsdPerMTok: 10_000_000 }],
  ["gpt-4.1", { contextWindow: 1_000_000, inputMicrosUsdPerMTok: 2_000_000, outputMicrosUsdPerMTok: 8_000_000 }],
  ["o3", { contextWindow: 200_000, inputMicrosUsdPerMTok: 2_000_000, outputMicrosUsdPerMTok: 8_000_000 }],
  ["o4-mini", { contextWindow: 200_000, inputMicrosUsdPerMTok: 1_100_000, outputMicrosUsdPerMTok: 4_400_000 }],
];

export function resolveModelSpec(upstreamModel: string): BuiltinModelSpec | null {
  const lower = upstreamModel.toLowerCase();
  for (const [prefix, spec] of BUILTIN_SPECS) {
    if (lower.startsWith(prefix)) return spec;
  }
  return null;
}

export function estimateCostMicrosUsd(
  profile: ModelProfileConfig,
  inputTokens: number,
  outputTokens: number,
): number {
  const fallback = resolveModelSpec(profile.upstreamModel);
  const inRate = profile.inputMicrosUsdPerMTok ?? fallback?.inputMicrosUsdPerMTok ?? 0;
  const outRate = profile.outputMicrosUsdPerMTok ?? fallback?.outputMicrosUsdPerMTok ?? 0;
  return Math.round((inputTokens * inRate + outputTokens * outRate) / 1_000_000);
}
