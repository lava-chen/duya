import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createMarketplaceCatalogHandler } from "./marketplace-catalog.js";

const contentTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
};

export function createWebServer(root = fileURLToPath(new URL("../client/", import.meta.url)), catalogFile?: string) {
  const directory = resolve(root);
  const marketplace = createMarketplaceCatalogHandler(catalogFile);
  return createServer(async (request, response) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { Allow: "GET, HEAD" }).end();
      return;
    }
    try {
      if (await marketplace(request, response)) return;
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const path = resolve(directory, "." + decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname));
      const type = contentTypes[extname(path)];
      if (!path.startsWith(directory + sep) || !type) {
        response.writeHead(404).end();
        return;
      }
      const bytes = await readFile(path);
      response.writeHead(200, { "Content-Type": type, "Content-Length": bytes.length });
      response.end(request.method === "GET" ? bytes : undefined);
    } catch {
      response.writeHead(404).end();
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const port = Number(process.env.DUYA_WEB_PORT ?? 5174);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid DUYA_WEB_PORT");
  const server = createWebServer();
  server.listen(port, "127.0.0.1", () => {
    const address = server.address();
    if (address && typeof address !== "string") process.stdout.write(`Duya Web at http://127.0.0.1:${address.port}/\n`);
  });
}
