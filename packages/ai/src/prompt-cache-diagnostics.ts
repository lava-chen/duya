import { createHmac, randomBytes } from "node:crypto";
import { constants, closeSync, fstatSync, openSync, writeSync } from "node:fs";
import { measurePromptCache } from "./usage.js";
import type { TokenUsage } from "./schema.js";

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
  const previous = new Map<string, Snapshot>();
  return ({ session, url, body, routingSessionId }) => {
    try {
      if (!enabled()) { previous.clear(); return; }
      const parsed = JSON.parse(body) as Record<string, unknown>;
      if (!Array.isArray(parsed.input)) return;
      const { input, tools, instructions, model, prompt_cache_key: cacheKey, ...controls } = parsed;
      const system = input.filter(item => item?.role === "developer" || item?.role === "system");
      const snapshot: Snapshot = {
        time: Date.now(),
        count: input.length,
        items: input.slice(0, MAX_ITEMS).map(hash),
        headers: {
          model: hash(model), system: hash([instructions, system]), tools: hash(tools),
          routing: hash([url, cacheKey, routingSessionId]), options: hash(controls),
        },
      };
      const id = hash(session);
      const prior = previous.get(id);
      previous.delete(id);
      previous.set(id, snapshot);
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
            cachedTokens: measured.cacheReadTokens ?? null });
        } catch { /* Diagnostics must not affect the request. */ }
      };
    } catch {
      return undefined;
    }
  };
}
