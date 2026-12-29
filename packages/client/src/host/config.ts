import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BUILTIN_MODEL_SPECS,
  type ModelProfile,
  type ModelProfileConfig,
  type ModelProtocol,
} from "@duya/ai";
import type { AuthAccount } from "@duya/ai/auth";
import type { McpRuntimeServerSpec, McpServerConfig } from "@duya/mcp";

export type RegisteredModelProfile = ModelProfileConfig | (ModelProfile & { selectionOnly?: true });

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

// Validated by (mtimeMs, size) so repeated profile lookups avoid re-reading and re-parsing models.json.
const registeredProfilesCache = new Map<
  string,
  { mtimeMs: number; size: number; profiles: RegisteredModelProfile[] }
>();

export function loadRegisteredProfiles(dataDir: string): RegisteredModelProfile[] {
  const modelsPath = path.join(dataDir, "models.json");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(modelsPath);
  } catch {
    registeredProfilesCache.delete(modelsPath);
    return [];
  }
  const cached = registeredProfilesCache.get(modelsPath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.profiles.map((p) => ({ ...p }));
  }
  try {
    const raw = JSON.parse(fs.readFileSync(modelsPath, "utf8")) as
      | RegisteredModelProfile[]
      | { profiles?: RegisteredModelProfile[] };
    const list = Array.isArray(raw) ? raw : raw.profiles;
    if (!Array.isArray(list)) {
      registeredProfilesCache.delete(modelsPath);
      return [];
    }
    const stored = list.map((p) => ({ ...p }));
    registeredProfilesCache.set(modelsPath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      profiles: stored,
    });
    return stored.map((p) => ({ ...p }));
  } catch {
    registeredProfilesCache.delete(modelsPath);
    return [];
  }
}

export function saveRegisteredProfiles(
  dataDir: string,
  profiles: readonly RegisteredModelProfile[],
): void {
  const modelsPath = path.join(dataDir, "models.json");
  fs.mkdirSync(dataDir, { recursive: true });
  const tmp = `${modelsPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ profiles }, null, 2), "utf8");
  fs.renameSync(tmp, modelsPath);
  try {
    const stat = fs.statSync(modelsPath);
    registeredProfilesCache.set(modelsPath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      profiles: profiles.map((p) => ({ ...p })),
    });
  } catch {
    registeredProfilesCache.delete(modelsPath);
  }
}

const PREFERRED_PROVIDER_ORDER = [
  "openai-codex",
  "anthropic",
  "openai",
  "openrouter",
  "github-copilot",
  "kimi-coding",
  "xai",
  "meta",
] as const;

const PREFERRED_DEFAULT_MODELS: Record<string, string> = {
  "openai-codex": "gpt-6.2-sol",
  openai: "gpt-4o",
  anthropic: "claude-sonnet-4-5-20250929",
  openrouter: "anthropic/claude-sonnet-4",
  "github-copilot": "claude-sonnet-4",
  "kimi-coding": "k2p5",
  xai: "grok-4",
  meta: "llama-4-maverick",
};

function isValidRegisteredProfile(value: unknown): value is RegisteredModelProfile {
  if (!value || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj.id !== "string" || obj.id.length === 0) return false;
  const isLegacy = typeof obj.protocol === "string" && typeof obj.upstreamModel === "string";
  const isAccountBacked = typeof obj.providerId === "string" && typeof obj.modelId === "string";
  return isLegacy || isAccountBacked;
}

function hasExplicitEnvModelConfig(): boolean {
  return Boolean(
    process.env.DUYA_MODEL_API_KEY ||
      process.env.ANTHROPIC_API_KEY ||
      process.env.OPENAI_API_KEY ||
      process.env.DUYA_MODEL_NAME ||
      process.env.DUYA_MODEL_BASE_URL ||
      process.env.DUYA_MODEL_PROTOCOL,
  );
}

function pickDefaultModelIdForProvider(providerId: string): string | undefined {
  const preferred = PREFERRED_DEFAULT_MODELS[providerId];
  if (
    preferred &&
    BUILTIN_MODEL_SPECS.some(
      (spec) => spec.providerId === providerId && spec.modelId === preferred,
    )
  ) {
    return preferred;
  }
  return BUILTIN_MODEL_SPECS.find((spec) => spec.providerId === providerId)?.modelId;
}

function pickDefaultProfileFromAccounts(dataDir: string): ModelProfile | undefined {
  const accountsPath = path.join(dataDir, "accounts.json");
  if (!fs.existsSync(accountsPath)) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(accountsPath, "utf8")) as unknown;
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;

  const accounts: AuthAccount[] = [];
  for (const entry of Object.values(raw as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object") continue;
    const candidate = entry as Partial<AuthAccount>;
    if (
      !candidate.meta ||
      typeof candidate.meta.accountId !== "string" ||
      typeof candidate.meta.providerId !== "string" ||
      candidate.meta.status === "needs_reauth" ||
      !candidate.credential
    ) {
      continue;
    }
    accounts.push(candidate as AuthAccount);
  }
  if (accounts.length === 0) return undefined;

  accounts.sort((a, b) => {
    const aReady = a.meta.status === "ready" ? 0 : 1;
    const bReady = b.meta.status === "ready" ? 0 : 1;
    if (aReady !== bReady) return aReady - bReady;
    const aIdx = PREFERRED_PROVIDER_ORDER.indexOf(
      a.meta.providerId as (typeof PREFERRED_PROVIDER_ORDER)[number],
    );
    const bIdx = PREFERRED_PROVIDER_ORDER.indexOf(
      b.meta.providerId as (typeof PREFERRED_PROVIDER_ORDER)[number],
    );
    const aRank = aIdx >= 0 ? aIdx : PREFERRED_PROVIDER_ORDER.length;
    const bRank = bIdx >= 0 ? bIdx : PREFERRED_PROVIDER_ORDER.length;
    if (aRank !== bRank) return aRank - bRank;
    return a.meta.accountId.localeCompare(b.meta.accountId);
  });

  for (const account of accounts) {
    const modelId = pickDefaultModelIdForProvider(account.meta.providerId);
    if (!modelId) continue;
    return {
      id: "default",
      providerId: account.meta.providerId,
      modelId,
      accountId: account.meta.accountId,
    };
  }
  return undefined;
}

/**
 * Resolves a profile solely from user-persisted `<dataDir>/models.json` or `<dataDir>/accounts.json`
 * without emitting the unauthenticated env/legacy fallback (used by provider-worker live reload).
 */
export function resolvePersistedModelProfile(
  dataDir: string,
  profileId: string,
): RegisteredModelProfile | undefined {
  const registered = loadRegisteredProfiles(dataDir).filter(isValidRegisteredProfile);
  const direct = registered.find((p) => p.id === profileId);
  if (direct) return direct;
  if (profileId === "default") {
    const primary = registered.find(p => !("selectionOnly" in p && p.selectionOnly));
    if (primary) return { ...primary, id: "default" };
    if (!hasExplicitEnvModelConfig()) {
      return pickDefaultProfileFromAccounts(dataDir);
    }
  }
  return undefined;
}

export function formatModelProfileLabel(profile: RegisteredModelProfile): {
  protocol: string;
  upstreamModel: string;
} {
  return "accountId" in profile
    ? { protocol: profile.providerId, upstreamModel: profile.modelId }
    : { protocol: profile.protocol, upstreamModel: profile.upstreamModel };
}

export function loadModelProfiles(dataDir: string): RegisteredModelProfile[] {
  const registered = loadRegisteredProfiles(dataDir).filter(isValidRegisteredProfile);
  if (registered.some(p => p.id === "default")) return registered;
  const primary = registered.find(p => !("selectionOnly" in p && p.selectionOnly));
  if (primary) return [{ ...primary, id: "default" }, ...registered];

  if (!hasExplicitEnvModelConfig()) {
    const accountDefault = pickDefaultProfileFromAccounts(dataDir);
    if (accountDefault) {
      return [accountDefault, ...registered];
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
    ...registered,
  ];
}

// Validated by (mtimeMs, size, ino) so repeated lookups avoid re-reading and re-parsing mcp.json.
const mcpServersCache = new Map<
  string,
  { mtimeMs: number; size: number; ino: number; servers: McpRuntimeServerSpec[] }
>();

/**
 * Loads user-level MCP server declarations from `<dataDir>/mcp.json` if present.
 * Returns `[]` when no user MCP config exists.
 */
export function loadMcpServers(dataDir: string): McpRuntimeServerSpec[] {
  const mcpPath = path.join(dataDir, "mcp.json");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(mcpPath);
  } catch {
    mcpServersCache.delete(mcpPath);
    return [];
  }
  const cached = mcpServersCache.get(mcpPath);
  if (
    cached &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size &&
    cached.ino === stat.ino
  ) {
    return structuredClone(cached.servers);
  }
  try {
    const raw = JSON.parse(fs.readFileSync(mcpPath, "utf8")) as
      | McpServerConfig[]
      | { servers?: McpServerConfig[] };
    const list = Array.isArray(raw) ? raw : raw?.servers;
    if (!Array.isArray(list)) {
      mcpServersCache.delete(mcpPath);
      return [];
    }
    const stored: McpRuntimeServerSpec[] = list
      .filter((item): item is McpServerConfig => Boolean(item && typeof item.id === "string"))
      .map((item) => ({
        ...item,
        origin: item.origin ?? { kind: "user", sourcePath: mcpPath },
        enabled: item.enabled ?? true,
      }));
    mcpServersCache.set(mcpPath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      ino: stat.ino,
      servers: stored,
    });
    return structuredClone(stored);
  } catch {
    mcpServersCache.delete(mcpPath);
    return [];
  }
}
