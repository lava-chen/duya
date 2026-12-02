export type ModelProtocol = "openai" | "anthropic";

export interface ModelProfileConfig {
  id: string;
  providerId?: string;
  protocol: ModelProtocol;
  upstreamModel: string;
  baseUrl?: string;
  apiKey?: string;
  inputMicrosUsdPerMTok?: number;
  outputMicrosUsdPerMTok?: number;
  contextWindow?: number;
}

export {
  buildModelKey,
  estimateCost,
  estimateCostMicrosUsd,
  isNearContextLimit,
  mergeModelSpec,
  remainingContextTokens,
  type BuiltinModelSpec,
} from "./catalog/index.js";
