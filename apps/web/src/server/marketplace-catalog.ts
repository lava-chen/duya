import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { MarketplaceCatalogSchema, MarketplacePluginIdSchema, MarketplaceVersionSchema, MAX_MARKETPLACE_INDEX } from "@duya/plugin";
import { createMarketplaceService, OFFICIAL_MARKETPLACE_URL } from "@duya/plugin/node";
import { MARKETPLACE_CATALOG_PATH, MARKETPLACE_SKILLS_PATH } from "../catalog-path.js";

/** Request input never selects a source. The local file is an operator-only test override. */
async function readCatalog(file?: string) {
  if (file) {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_MARKETPLACE_INDEX) throw new Error("Invalid catalog file");
      const buffer = Buffer.alloc(stat.size + 1);
      let used = 0;
      while (used < buffer.length) {
        const { bytesRead } = await handle.read(buffer, used, buffer.length - used);
        if (!bytesRead) break;
        used += bytesRead;
      }
      if (used !== stat.size) throw new Error("The catalog file changed during read");
      return buffer.subarray(0, used);
    } finally { await handle.close(); }
  }

  const options = { redirect: "error", signal: AbortSignal.timeout(10_000) } as const;
  // Match the in-app catalog: v4 is current (eight official packages);
  // older indexes are only a 404 fallback, never the primary source.
  let response = await fetch(new URL("marketplace-v4.json", OFFICIAL_MARKETPLACE_URL), options);
  if (response.status === 404) {
    await response.body?.cancel();
    response = await fetch(OFFICIAL_MARKETPLACE_URL, options);
  }
  if (response.status === 404) {
    await response.body?.cancel();
    response = await fetch(new URL("marketplace-v1.json", OFFICIAL_MARKETPLACE_URL), options);
  }
  const length = response.headers.get("content-length");
  if (!response.ok || !response.body || (length && Number(length) > MAX_MARKETPLACE_INDEX)) {
    await response.body?.cancel();
    throw new Error("Catalog unavailable");
  }
  const reader = response.body.getReader();
  let total = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_MARKETPLACE_INDEX) throw new Error("The catalog exceeds its size limit");
      chunks.push(value);
    }
  } finally { await reader.cancel(); }
  return Buffer.concat(chunks, total);
}

export function createMarketplaceCatalogHandler(file = process.env.DUYA_MARKETPLACE_CATALOG_FILE?.trim()) {
  let pending: Promise<Buffer> | undefined;
  // Only preview methods are exposed here; the installation service is never invoked by Web.
  // Pin the preview service to the official v4 index (with the service's
  // own 404 fallback chain) so Web previews match the in-app catalog.
  const preview = createMarketplaceService({ dataDir: process.cwd(), ...(file ? { catalogFile: file } : {}),
    catalogUrl: new URL("marketplace-v4.json", OFFICIAL_MARKETPLACE_URL).href });
  const previews = new Map<string, Promise<Buffer>>();
  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    const skills = request.url?.split("?", 1)[0] === MARKETPLACE_SKILLS_PATH;
    if (request.url !== MARKETPLACE_CATALOG_PATH && !skills) return false;
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { Allow: "GET, HEAD" }).end();
      return true;
    }
    if (request.headers["sec-fetch-site"] === "cross-site") {
      response.writeHead(403).end();
      return true;
    }
    try {
      if (skills) {
        const raw = request.url!;
        const params = new URL(raw, "http://localhost").searchParams;
        const id = params.get("id");
        const version = params.get("version");
        const skill = params.get("skill");
        const offset = params.get("offset");
        if (raw.length > 1024 || !MarketplacePluginIdSchema.safeParse(id).success || !MarketplaceVersionSchema.safeParse(version).success ||
            [...params].length !== 2 + Number(skill !== null) + Number(offset !== null) ||
            (offset !== null && (skill !== null || !/^\d{1,3}$/u.test(offset) || Number(offset) > 512)) ||
            (skill !== null && !/^[A-Za-z0-9_-]{1,220}$/u.test(skill))) {
          response.writeHead(400, { "Cache-Control": "no-store" }).end();
          return true;
        }
        const key = JSON.stringify([id, version, skill, offset]);
        let result = previews.get(key);
        if (!result) {
          if (previews.size >= 8) {
            response.writeHead(503, { "Cache-Control": "no-store" }).end();
            return true;
          }
          result = (skill === null ? preview.listSkills(id!, version!, Number(offset ?? 0)) : preview.readSkill(id!, version!, skill))
            .then(data => Buffer.from(JSON.stringify(data))).finally(() => { previews.delete(key); });
          previews.set(key, result);
        }
        const bytes = await result;
        response.writeHead(200, { "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8",
          "Content-Length": bytes.byteLength, "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin" });
        response.end(request.method === "GET" ? bytes : undefined);
        return true;
      }
      pending ??= readCatalog(file).then(bytes => {
        const data = MarketplaceCatalogSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
        return Buffer.from(JSON.stringify(data));
      }).finally(() => { pending = undefined; });
      const bytes = await pending;
      response.writeHead(200, {
        "Cache-Control": "no-store",
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": bytes.byteLength,
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
      });
      response.end(request.method === "GET" ? bytes : undefined);
    } catch {
      // Do not put a local file name or network details in a browser response.
      response.writeHead(503, { "Cache-Control": "no-store" }).end();
    }
    return true;
  };
}

