import { createHmac, randomBytes } from "node:crypto";
import { constants, closeSync, fstatSync, openSync, writeSync } from "node:fs";
import { measurePromptCache } from "./index.js";
import type { TokenUsage } from "../core/schema.js";

export type PromptCacheDiagnostics = (request: {
  session: string; url: string; body: string; routingSessionId: string | null;
}) => ((usage?: TokenUsage) => void) | undefined;

const MAX_LOG_BYTES = 256 * 1024;
const MAX_SESSIONS = 16;
const MAX_ITEMS = 4096;

function appendPrivate(file: string, record: object): void {
  const json = JSON.stringify(record) + "\n";
  const fd = openSync(file, constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY |
    constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() ||
        (stat.mode & 0o077) !== 0 || stat.size + Buffer.byteLength(json) > MAX_LOG_BYTES) return;
    writeSync(fd, json);
  } finally {
    closeSync(fd);
  }
}

export function createPromptCacheDiagnostics(file: string, enabled: () => boolean = () => true): PromptCacheDiagnostics {
  // Process-local key: logged IDs are not reversible or linkable across restarts.
  const key = randomBytes(32);
  const hash = (value: unknown) => createHmac("sha256", key).update(JSON.stringify(value) ?? "undefined").digest("hex");
  type Snapshot = {
    time: number; items: string[]; count: number; headers: Record<string, string>;
  };
  // One comparison chain per (session, endpoint): a provider or endpoint switch
  // starts a fresh chain instead of being compared against another provider's
  // prefix, which would report a meaningless "everything changed" diff.
  const previous = new Map<string, Snapshot>();
  return ({ session, url, body, routingSessionId }) => {
    try {
      if (!enabled()) { previous.clear(); return; }
      const parsed = JSON.parse(body) as Record<string, unknown>;
      // Normalize every supported wire shape to one ordered item list plus
      // section hashes. Responses API: `input` (system/developer items first).
      // Chat/messages APIs (Anthropic, OpenAI chat, DeepSeek, Bedrock): `messages`
      // plus a separate `system` field (and `toolConfig` for Bedrock); Vertex
      // uses `contents` + `systemInstruction`. The system prefix is hashed as
      // the first item so a system change breaks the common prefix at index 0,
      // matching the actual model prefix.
      let items: unknown[] | undefined;
      let system: unknown;
      let tools: unknown;
      let model: unknown;
      let routing: unknown;
      let options: Record<string, unknown>;
      if (Array.isArray(parsed.input)) {
        const { input, tools: t, instructions, model: m, prompt_cache_key: cacheKey, ...controls } = parsed;
        items = input;
        system = [instructions, input.filter(item => item?.role === "developer" || item?.role === "system")];
        tools = t;
        model = m;
        routing = [url, cacheKey, routingSessionId];
        options = controls;
      } else if (Array.isArray(parsed.messages) || Array.isArray(parsed.contents)) {
        const { messages, contents, system: s, systemInstruction, tools: t, toolConfig, model: m, ...controls } = parsed;
        const list = (messages ?? contents) as unknown[];
        items = s !== undefined || systemInstruction !== undefined ? [s ?? systemInstruction, ...list] : list;
        system = s ?? systemInstruction;
        tools = t ?? toolConfig;
        model = m;
        routing = [url, routingSessionId];
        options = controls;
      } else {
        return;
      }
      const snapshot: Snapshot = {
        time: Date.now(),
        count: items.length,
        items: items.slice(0, MAX_ITEMS).map(hash),
        headers: {
          model: hash(model), system: hash(system), tools: hash(tools),
          routing: hash(routing), options: hash(options),
        },
      };
      const id = hash(session);
      const chainId = hash([session, url]);
      const prior = previous.get(chainId);
      previous.delete(chainId);
      previous.set(chainId, snapshot);
      if (previous.size > MAX_SESSIONS) previous.delete(previous.keys().next().value!);

      let matched = 0;
      while (prior && matched < Math.min(prior.items.length, snapshot.items.length)
        && prior.items[matched] === snapshot.items[matched]) matched++;
      const comparison = prior ? {
        gapMs: snapshot.time - prior.time,
        priorInputItems: prior.count,
        commonInputItems: matched,
        comparisonTruncated: matched === MAX_ITEMS && Math.min(prior.count, snapshot.count) > MAX_ITEMS,
        changedSections: Object.keys(snapshot.headers).filter(key => prior.headers[key] !== snapshot.headers[key]),
      } : null;
      return usage => {
        try {
          if (!enabled()) return;
          const measured = measurePromptCache(usage);
          appendPrivate(file, { at: new Date(snapshot.time).toISOString(), session: id.slice(0, 16),
            inputItems: snapshot.count, comparison, inputTokens: measured.totalInputTokens ?? null,
            cachedTokens: measured.cacheReadTokens ?? null,
            cacheWriteTokens: measured.cacheWriteTokens ?? null });
        } catch { /* Diagnostics must not affect the request. */ }
      };
    } catch {
      return undefined;
    }
  };
}
