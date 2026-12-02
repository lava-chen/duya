import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelProfileConfig, ModelProtocol } from "@duya/ai";

export function defaultDataDir(): string {
  return process.env.DUYA_DATA_DIR || path.join(os.homedir(), ".duya");
}

function inferProtocol(): ModelProtocol {
  const raw = process.env.DUYA_MODEL_PROTOCOL?.toLowerCase();
  if (raw === "anthropic" || raw === "openai") return raw;
  if (process.env.ANTHROPIC_API_KEY && !process.env.OPENAI_API_KEY) {
    return "anthropic";
  }
  return "openai";
}

export function loadModelProfiles(dataDir: string): ModelProfileConfig[] {
  const modelsPath = path.join(dataDir, "models.json");
  if (fs.existsSync(modelsPath)) {
    const raw = JSON.parse(fs.readFileSync(modelsPath, "utf8")) as
      | ModelProfileConfig[]
      | { profiles?: ModelProfileConfig[] };
    const list = Array.isArray(raw) ? raw : raw.profiles;
    if (Array.isArray(list) && list.length > 0) {
      return list;
    }
  }

  const protocol = inferProtocol();
  const apiKey =
    process.env.DUYA_MODEL_API_KEY ??
    (protocol === "anthropic"
      ? process.env.ANTHROPIC_API_KEY
      : process.env.OPENAI_API_KEY) ??
    "";
  const upstreamModel =
    process.env.DUYA_MODEL_NAME ??
    (protocol === "anthropic" ? "claude-sonnet-4-20250514" : "gpt-4o");

  return [
    {
      id: "default",
      protocol,
      upstreamModel,
      ...(process.env.DUYA_MODEL_BASE_URL ? { baseUrl: process.env.DUYA_MODEL_BASE_URL } : {}),
      ...(apiKey ? { apiKey } : {}),
    },
  ];
}
