import { createHash } from "node:crypto";
import { flattenSystemPrompt, type ModelCompleteRequest } from "@duya/ai/schema";

export interface AssemblyFingerprint {
  readonly systemPrompt: string;
  readonly tools: string;
}

export interface AssemblyDriftResult {
  readonly drifted: boolean;
  readonly systemChanged: boolean;
  readonly toolsChanged: boolean;
  readonly current: AssemblyFingerprint;
  readonly previous?: AssemblyFingerprint;
}

export interface AssemblyDriftTracker {
  check(
    key: string,
    request: Pick<ModelCompleteRequest, "system" | "tools">,
  ): AssemblyDriftResult;
  reset(key?: string): void;
}

function sha256Hex16(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

/**
 * Recursively canonicalizes object keys while preserving array order.
 * Tracks only active ancestors so shared non-cyclic references succeed
 * while genuine cycles throw TypeError.
 */
function canonicalizeValue(value: unknown, ancestors: WeakSet<object>): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (ancestors.has(value)) {
    throw new TypeError("Cannot fingerprint cyclic object in tool schema");
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => {
        const normalized = canonicalizeValue(item, ancestors);
        return normalized === undefined || typeof normalized === "function" || typeof normalized === "symbol"
          ? null
          : normalized;
      });
    }
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry === undefined || typeof entry === "function" || typeof entry === "symbol") {
        continue;
      }
      const normalized = canonicalizeValue(entry, ancestors);
      if (normalized !== undefined) {
        sorted[key] = normalized;
      }
    }
    return sorted;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Produces stable 16-char SHA-256 fingerprints for the cache-sensitive prefix
 * (system prompt and tool definitions). Preserves exact system whitespace and
 * tool array order because provider prompt caches are sensitive to both.
 */
export function fingerprintAssembly(
  request: Pick<ModelCompleteRequest, "system" | "tools">,
): AssemblyFingerprint {
  const systemText = flattenSystemPrompt(request.system);
  const ancestors = new WeakSet<object>();
  const normalizedTools = (request.tools ?? []).map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: canonicalizeValue(tool.inputSchema, ancestors),
  }));
  const toolsJson = JSON.stringify(normalizedTools);
  return {
    systemPrompt: sha256Hex16(systemText),
    tools: sha256Hex16(toolsJson),
  };
}

/**
 * Tracks per-key assembly fingerprints across requests to detect prompt-cache
 * prefix drift in the system prompt or tool definitions.
 */
export function createAssemblyDriftTracker(): AssemblyDriftTracker {
  const previousByKey = new Map<string, AssemblyFingerprint>();
  return {
    check(key, request) {
      // Compute before updating map so cyclic-input errors leave prior state intact.
      const current = fingerprintAssembly(request);
      const previous = previousByKey.get(key);
      previousByKey.set(key, current);
      if (!previous) {
        return {
          drifted: false,
          systemChanged: false,
          toolsChanged: false,
          current,
        };
      }
      const systemChanged = previous.systemPrompt !== current.systemPrompt;
      const toolsChanged = previous.tools !== current.tools;
      return {
        drifted: systemChanged || toolsChanged,
        systemChanged,
        toolsChanged,
        current,
        previous,
      };
    },
    reset(key) {
      if (key === undefined) {
        previousByKey.clear();
      } else {
        previousByKey.delete(key);
      }
    },
  };
}
