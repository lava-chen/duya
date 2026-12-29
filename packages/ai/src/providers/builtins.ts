import type { ModelCapability } from "@duya-ai/protocol/model-catalog";
import { anthropicOAuth } from "../auth/anthropic.js";
import { githubCopilotOAuth, GITHUB_COPILOT_HEADERS } from "../auth/github-copilot.js";
import { kimiCodingOAuth } from "../auth/kimi-coding.js";
import { metaOAuth } from "../auth/meta.js";
import { openAIChatGPTOAuth } from "../auth/openai-chatgpt.js";
import { extractCodexAccountId, openAICodexOAuth } from "../auth/openai-codex.js";
import { openRouterOAuth } from "../auth/openrouter.js";
import { xaiOAuth } from "../auth/xai.js";
import {
  createOpenAiCompatibleDiscovery,
  discoverAnthropicModels,
  discoverGitHubCopilotModels,
  discoverOllamaModels,
  discoverOpenAICodexModels,
  discoverOpenAiModels,
  discoverOpenRouterModels,
  type DiscoverModelsContext,
  type DiscoverModelsResult,
} from "../catalog/discovery.js";
import { GEMINI_LIVE_WEBSOCKET_ENDPOINT } from "./google/realtime-endpoint.js";
import { OPENAI_REALTIME_WEBSOCKET_ENDPOINT } from "./openai/realtime-endpoint.js";
import { createGeminiLiveAdapter, GEMINI_LIVE_MODEL, geminiLiveCatalog } from "./google/realtime.js";
import { createOpenAIRealtimeAdapter, OPENAI_REALTIME_MODEL, openAIRealtimeCatalog } from "./openai/realtime.js";
import { decideOpenAI, OPENAI_DECISION_ENDPOINT, OPENAI_DECISION_MODEL } from "./openai/decision.js";
import { decideOpenAIBatch, openAIDecisionBatchFeatures } from "./openai/decision-batch.js";
import { decideOpenRouter, openRouterDecisionFeatures, OPENROUTER_DECISION_ENDPOINT, openRouterDecisionModels } from "./openrouter/decision.js";
import type { DecisionProviderDefinition } from "./shared/decision-provider.js";

import type { OAuthStrategy } from "../auth/types.js";
import type { RealtimeAdapter } from "../inference/realtime/protocol.js";
import type { ApiFamily, ModelCompleteRequest } from "../core/schema.js";

export interface RealtimeProviderDefinition {
  /** Match explicitly supported models; the Completion API family is independent. */
  supportsModel(modelId: string): boolean;
  createAdapter(apiKey: string): RealtimeAdapter;
  readonly endpoint?: string;
}

export interface ProviderCatalogDeclaration {
  readonly modelId: string;
  readonly displayName: string;
  readonly interfaces: readonly Exclude<ModelCapability, { kind: "generation" | "action" }>[];
}

function realtime(modelId: string, endpoint: string, createAdapter: RealtimeProviderDefinition["createAdapter"]): RealtimeProviderDefinition {
  return { supportsModel: id => id === modelId, endpoint, createAdapter };
}

function decisionCatalog(modelId: string, displayName: string, protocol: string, features: ReturnType<typeof openAIDecisionBatchFeatures>, single = false): ProviderCatalogDeclaration {
  if (!features) throw new Error("Decision catalog declaration has no corresponding executable route");
  return { modelId, displayName, interfaces: [
    ...(single ? [{ kind: "decision", id: "duya.decision@1", protocol, ...features } as const] : []),
    { kind: "decision", id: "duya.decision@2", protocol, ...features },
  ] };
}

export interface ProviderDefinition {
  id: string;
  family: ApiFamily;
  baseUrl: string;
  oauth?: OAuthStrategy;
  realtime?: RealtimeProviderDefinition;
  catalog?: readonly ProviderCatalogDeclaration[];
  decision?: DecisionProviderDefinition;
  buildHeaders?(token: string, authType?: "api_key" | "oauth"): Record<string, string | null>;
  transformBody?(body: Record<string, unknown>, request: ModelCompleteRequest): Record<string, unknown>;
  discoverModels?(ctx: DiscoverModelsContext): Promise<DiscoverModelsResult>;
}

export const builtinProviders: readonly ProviderDefinition[] = [
  {
    id: "amazon-bedrock",
    family: "bedrock-converse",
    baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
  },
  {
    id: "ant-ling",
    family: "openai-chat",
    baseUrl: "https://api.ant-ling.com/v1",
    discoverModels: createOpenAiCompatibleDiscovery("ant-ling"),
  },
  {
    id: "anthropic",
    family: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    oauth: anthropicOAuth(),
    buildHeaders: (token, authType): Record<string, string | null> =>
      authType === "oauth"
        ? {
            "x-api-key": null,
            authorization: `Bearer ${token}`,
            "anthropic-beta": "oauth-2025-04-20",
          }
        : {},
    discoverModels: discoverAnthropicModels,
  },
  {
    id: "azure",
    family: "openai-responses",
    baseUrl: "",
  },
  {
    id: "baseten",
    family: "openai-chat",
    baseUrl: "https://inference.baseten.co/v1",
    discoverModels: createOpenAiCompatibleDiscovery("baseten"),
  },
  {
    id: "cerebras",
    family: "openai-chat",
    baseUrl: "https://api.cerebras.ai/v1",
    discoverModels: createOpenAiCompatibleDiscovery("cerebras"),
  },
  {
    id: "cloudflare-ai-gateway",
    family: "openai-chat",
    baseUrl: "https://gateway.ai.cloudflare.com/v1",
  },
  {
    id: "cloudflare-workers-ai",
    family: "openai-chat",
    baseUrl: "https://api.cloudflare.com/client/v4/accounts",
  },
  {
    id: "deepseek",
    family: "openai-chat",
    baseUrl: "https://api.deepseek.com/v1",
    discoverModels: createOpenAiCompatibleDiscovery("deepseek"),
  },
  {
    id: "fireworks",
    family: "anthropic-messages",
    baseUrl: "https://api.fireworks.ai/inference",
  },
  {
    id: "github-copilot",
    family: "openai-chat",
    baseUrl: "https://api.individual.githubcopilot.com",
    oauth: githubCopilotOAuth(),
    buildHeaders: () => ({ ...GITHUB_COPILOT_HEADERS }),
    discoverModels: discoverGitHubCopilotModels,
  },
  {
    id: "google",
    family: "openai-chat",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    discoverModels: createOpenAiCompatibleDiscovery("google"),
    realtime: realtime(GEMINI_LIVE_MODEL, GEMINI_LIVE_WEBSOCKET_ENDPOINT, apiKey => createGeminiLiveAdapter({ apiKey })),
    catalog: [{ modelId: GEMINI_LIVE_MODEL, displayName: "Gemini 4 Live", interfaces: [geminiLiveCatalog] }],
  },
  {
    id: "google-vertex",
    family: "google-vertex",
    baseUrl: "",
  },
  {
    id: "groq",
    family: "openai-chat",
    baseUrl: "https://api.groq.com/openai/v1",
    discoverModels: createOpenAiCompatibleDiscovery("groq"),
  },
  {
    id: "huggingface",
    family: "openai-chat",
    baseUrl: "https://router.huggingface.co/v1",
    discoverModels: createOpenAiCompatibleDiscovery("huggingface"),
  },
  {
    id: "kimi-coding",
    family: "openai-chat",
    baseUrl: "https://api.kimi.com/coding/v1",
    oauth: kimiCodingOAuth(),
    discoverModels: createOpenAiCompatibleDiscovery("kimi-coding"),
  },
  {
    id: "meta",
    family: "openai-responses",
    baseUrl: "https://api.meta.ai/v1",
    oauth: metaOAuth(),
    discoverModels: createOpenAiCompatibleDiscovery("meta"),
  },
  {
    id: "minimax",
    family: "anthropic-messages",
    baseUrl: "https://api.minimax.io/anthropic",
  },
  {
    id: "minimax-cn",
    family: "anthropic-messages",
    baseUrl: "https://api.minimaxi.com/anthropic",
  },
  {
    id: "mistral",
    family: "openai-chat",
    baseUrl: "https://api.mistral.ai/v1",
    discoverModels: createOpenAiCompatibleDiscovery("mistral"),
  },
  {
    id: "moonshotai",
    family: "openai-chat",
    baseUrl: "https://api.moonshot.ai/v1",
    discoverModels: createOpenAiCompatibleDiscovery("moonshotai"),
  },
  {
    id: "moonshotai-cn",
    family: "openai-chat",
    baseUrl: "https://api.moonshot.cn/v1",
    discoverModels: createOpenAiCompatibleDiscovery("moonshotai-cn"),
  },
  {
    id: "nvidia",
    family: "openai-chat",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    discoverModels: createOpenAiCompatibleDiscovery("nvidia"),
  },
  {
    id: "openai",
    family: "openai-chat",
    baseUrl: "https://api.openai.com/v1",
    oauth: openAIChatGPTOAuth(),
    discoverModels: discoverOpenAiModels,
    decision: {
      endpoint: OPENAI_DECISION_ENDPOINT,
      batch: { features: openAIDecisionBatchFeatures, decide: decideOpenAIBatch },
      single: {
        supportsModel: modelId => modelId === OPENAI_DECISION_MODEL,
        decide: (_modelId, request, options) => decideOpenAI({ ...request, model: OPENAI_DECISION_MODEL }, options),
      },
    },
    realtime: realtime(OPENAI_REALTIME_MODEL, OPENAI_REALTIME_WEBSOCKET_ENDPOINT, apiKey => createOpenAIRealtimeAdapter({ apiKey })),
    catalog: [
      { modelId: OPENAI_REALTIME_MODEL, displayName: "GPT Realtime 2.1", interfaces: [openAIRealtimeCatalog] },
      decisionCatalog(OPENAI_DECISION_MODEL, "GPT-6 Luna", "openai-decisions", openAIDecisionBatchFeatures(OPENAI_DECISION_MODEL), true),
    ],
  },
  {
    // A custom account must always supply its own endpoint; it has no vendor fallback.
    id: "openai-compatible",
    family: "openai-chat",
    baseUrl: "",
  },
  {
    id: "openai-codex",
    family: "openai-responses",
    baseUrl: "https://chatgpt.com/backend-api",
    oauth: openAICodexOAuth(),
    buildHeaders: (token) => {
      const accountId = extractCodexAccountId(token);
      return {
        originator: "duya",
        ...(accountId ? { "chatgpt-account-id": accountId } : {}),
      };
    },
    discoverModels: discoverOpenAICodexModels,
  },
  {
    id: "opencode",
    family: "openai-chat",
    baseUrl: "https://opencode.ai/zen/v1",
    discoverModels: createOpenAiCompatibleDiscovery("opencode"),
  },
  {
    id: "opencode-go",
    family: "openai-chat",
    baseUrl: "https://opencode.ai/zen/go/v1",
    discoverModels: createOpenAiCompatibleDiscovery("opencode-go"),
  },
  {
    id: "openrouter",
    family: "openai-chat",
    baseUrl: "https://openrouter.ai/api/v1",
    oauth: openRouterOAuth(),
    discoverModels: discoverOpenRouterModels,
    decision: {
      endpoint: OPENROUTER_DECISION_ENDPOINT,
      batch: { features: openRouterDecisionFeatures, decide: decideOpenRouter },
    },
    catalog: openRouterDecisionModels.map(({ modelId, displayName }) =>
      decisionCatalog(modelId, displayName, "openrouter-decisions", openRouterDecisionFeatures(modelId))),
  },
  {
    id: "qwen-token-plan",
    family: "openai-chat",
    baseUrl: "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1",
    discoverModels: createOpenAiCompatibleDiscovery("qwen-token-plan"),
  },
  {
    id: "qwen-token-plan-cn",
    family: "openai-chat",
    baseUrl: "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1",
    discoverModels: createOpenAiCompatibleDiscovery("qwen-token-plan-cn"),
  },
  {
    id: "qwen-token-plan-individual",
    family: "openai-chat",
    baseUrl: "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1",
    discoverModels: createOpenAiCompatibleDiscovery("qwen-token-plan-individual"),
  },
  {
    id: "qwen-token-plan-individual-cn",
    family: "openai-chat",
    baseUrl: "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1",
    discoverModels: createOpenAiCompatibleDiscovery("qwen-token-plan-individual-cn"),
  },
  {
    id: "together",
    family: "openai-chat",
    baseUrl: "https://api.together.ai/v1",
    discoverModels: createOpenAiCompatibleDiscovery("together"),
  },
  {
    id: "vercel-ai-gateway",
    family: "anthropic-messages",
    baseUrl: "https://ai-gateway.vercel.sh",
    discoverModels: createOpenAiCompatibleDiscovery("vercel-ai-gateway"),
  },
  {
    id: "xai",
    family: "openai-chat",
    baseUrl: "https://api.x.ai/v1",
    oauth: xaiOAuth(),
    discoverModels: createOpenAiCompatibleDiscovery("xai"),
  },
  {
    id: "xiaomi",
    family: "openai-chat",
    baseUrl: "https://api.xiaomimimo.com/v1",
    discoverModels: createOpenAiCompatibleDiscovery("xiaomi"),
  },
  {
    id: "xiaomi-token-plan-ams",
    family: "openai-chat",
    baseUrl: "https://token-plan-ams.xiaomimimo.com/v1",
    discoverModels: createOpenAiCompatibleDiscovery("xiaomi-token-plan-ams"),
  },
  {
    id: "xiaomi-token-plan-cn",
    family: "openai-chat",
    baseUrl: "https://token-plan-cn.xiaomimimo.com/v1",
    discoverModels: createOpenAiCompatibleDiscovery("xiaomi-token-plan-cn"),
  },
  {
    id: "xiaomi-token-plan-sgp",
    family: "openai-chat",
    baseUrl: "https://token-plan-sgp.xiaomimimo.com/v1",
    discoverModels: createOpenAiCompatibleDiscovery("xiaomi-token-plan-sgp"),
  },
  {
    id: "zai",
    family: "openai-chat",
    baseUrl: "https://api.z.ai/api/coding/paas/v4",
    discoverModels: createOpenAiCompatibleDiscovery("zai"),
  },
  {
    id: "zai-coding-cn",
    family: "openai-chat",
    baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
    discoverModels: createOpenAiCompatibleDiscovery("zai-coding-cn"),
  },
  {
    id: "ollama",
    family: "openai-chat",
    baseUrl: "http://127.0.0.1:11434/v1",
    discoverModels: discoverOllamaModels,
  },
];

/** Validate executable metadata when registering trusted Provider definitions, not at invocation time. */
export function assertCatalogRoutes(provider: ProviderDefinition): void {
  const seen = new Set<string>();
  for (const model of provider.catalog ?? []) {
    if (!model.modelId || seen.has(model.modelId) || !model.interfaces.length) throw new Error("Invalid provider catalog model");
    seen.add(model.modelId);
    const ids = new Set<string>();
    for (const spec of model.interfaces) {
      if (ids.has(spec.id)) throw new Error("Duplicate provider catalog interface");
      ids.add(spec.id);
      if (spec.kind === "realtime") {
        if (spec.id === "duya.realtime@1" && provider.realtime?.supportsModel(model.modelId)) continue;
      } else if (spec.kind === "decision") {
        if (spec.id === "duya.decision@1" && provider.decision?.single?.supportsModel(model.modelId)
            && spec.maxQuestions === 1 && spec.stateKinds.length === 1 && spec.stateKinds[0] === "text"
            && spec.questionKinds.length === 1 && spec.questionKinds[0] === "choice") continue;
        const actual = provider.decision?.batch?.features(model.modelId);
        if (spec.id === "duya.decision@2" && actual
            && actual.maxQuestions === spec.maxQuestions && actual.maxChoices === spec.maxChoices
            && actual.maxScoreLevels === spec.maxScoreLevels
            && actual.stateKinds.join(",") === spec.stateKinds.join(",")
            && actual.questionKinds.join(",") === spec.questionKinds.join(",")) continue;
      }
      throw new Error(`Provider catalog has no matching route for ${provider.id}/${model.modelId}/${spec.id}`);
    }
  }
}


/** Host pin only: derived from the same definitions as runtime dispatch. */
export function builtinInferenceEndpoint(capabilityId: string, model: { providerId: string; modelId: string }): string | undefined {
  const provider = builtinProviders.find(row => row.id === model.providerId);
  if (capabilityId === "duya.realtime@1" && provider?.realtime?.supportsModel(model.modelId)) {
    return provider.realtime.endpoint?.replace(/^wss:/u, "https:");
  }
  if (capabilityId === "duya.decision@1" && provider?.decision?.single?.supportsModel(model.modelId)) {
    return provider.decision.endpoint;
  }
  return undefined;
}
