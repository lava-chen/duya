import React from "react";
import { Icon } from "@duya/ui/primitives";
import anthropic from "./assets/provider-logos/anthropic.svg?inline";
import aws from "./assets/provider-logos/aws.svg?inline";
import azure from "./assets/provider-logos/azure.svg?inline";
import cloudflare from "./assets/provider-logos/cloudflare.svg?inline";
import deepseek from "./assets/provider-logos/deepseek.svg?inline";
import fireworks from "./assets/provider-logos/fireworks.svg?inline";
import githubcopilot from "./assets/provider-logos/githubcopilot.svg?inline";
import google from "./assets/provider-logos/google.svg?inline";
import googlecloud from "./assets/provider-logos/googlecloud.svg?inline";
import groq from "./assets/provider-logos/groq.svg?inline";
import huggingface from "./assets/provider-logos/huggingface.svg?inline";
import kimi from "./assets/provider-logos/kimi.svg?inline";
import meta from "./assets/provider-logos/meta.svg?inline";
import minimax from "./assets/provider-logos/minimax.svg?inline";
import mistral from "./assets/provider-logos/mistral.svg?inline";
import nvidia from "./assets/provider-logos/nvidia.svg?inline";
import ollama from "./assets/provider-logos/ollama.svg?inline";
import openai from "./assets/provider-logos/openai.svg?inline";
import opencodeLogoLight from "./assets/provider-logos/opencode-logo-light.svg?inline";
import openrouter from "./assets/provider-logos/openrouter.svg?inline";
import qwen from "./assets/provider-logos/qwen.svg?inline";
import together from "./assets/provider-logos/together.svg?inline";
import vercel from "./assets/provider-logos/vercel.svg?inline";
import xai from "./assets/provider-logos/xai.svg?inline";
import zhipu from "./assets/provider-logos/zhipu.svg?inline";

// Only known catalog IDs resolve to a packaged brand mark. Never fetch provider-controlled URLs.
const logos = new Map<string, string>([
  ["amazon-bedrock", aws],
  ["anthropic", anthropic],
  ["azure", azure],
  ["cloudflare-ai-gateway", cloudflare],
  ["cloudflare-workers-ai", cloudflare],
  ["deepseek", deepseek],
  ["fireworks", fireworks],
  ["github-copilot", githubcopilot],
  ["google", google],
  ["google-vertex", googlecloud],
  ["groq", groq],
  ["huggingface", huggingface],
  ["kimi-coding", kimi],
  ["meta", meta],
  ["minimax", minimax],
  ["minimax-cn", minimax],
  ["mistral", mistral],
  ["moonshotai", kimi],
  ["moonshotai-cn", kimi],
  ["nvidia", nvidia],
  ["ollama", ollama],
  ["openai", openai],
  ["openai-codex", openai],
  ["opencode", opencodeLogoLight],
  ["opencode-go", opencodeLogoLight],
  ["openrouter", openrouter],
  ["qwen-token-plan", qwen],
  ["qwen-token-plan-cn", qwen],
  ["qwen-token-plan-individual", qwen],
  ["qwen-token-plan-individual-cn", qwen],
  ["together", together],
  ["vercel-ai-gateway", vercel],
  ["xai", xai],
  ["zai", zhipu],
  ["zai-coding-cn", zhipu],
]);

export function ModelProviderIcon({ providerId }: { providerId?: string }) {
  const logo = providerId === undefined ? undefined : logos.get(providerId);
  return <span className="duya-model-provider-icon" aria-hidden="true">
    {logo ? <img src={logo} alt="" draggable={false} /> : <Icon name={providerId === undefined ? "settings" : "models"} />}
  </span>;
}
