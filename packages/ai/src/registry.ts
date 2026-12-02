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

export { resolveModelSpec, estimateCostMicrosUsd, type BuiltinModelSpec } from "./catalog.js";
