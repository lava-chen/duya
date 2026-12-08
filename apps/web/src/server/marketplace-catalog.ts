import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { MarketplaceCatalogSchema, MAX_MARKETPLACE_INDEX } from "@duya/plugin";
import { OFFICIAL_MARKETPLACE_URL } from "@duya/plugin/node";
import { MARKETPLACE_CATALOG_PATH } from "../catalog-path.js";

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

  const response = await fetch(OFFICIAL_MARKETPLACE_URL, {
    redirect: "error", signal: AbortSignal.timeout(10_000),
  });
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
  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    if (request.url !== MARKETPLACE_CATALOG_PATH) return false;
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { Allow: "GET, HEAD" }).end();
      return true;
    }
    if (request.headers["sec-fetch-site"] === "cross-site") {
      response.writeHead(403).end();
      return true;
    }
    try {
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
