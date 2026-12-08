import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createWebServer } from "../../src/server/main";

it("serves the browser bundle and leaves Kernel operations to the client", async () => {
  const directory = await mkdtemp(join(tmpdir(), "duya-web-test-"));
  const server = createWebServer(directory);
  try {
    await writeFile(join(directory, "index.html"), "<title>Duya</title>");
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Server did not bind");
    const origin = `http://127.0.0.1:${address.port}`;
    const document = await fetch(origin);
    expect(document.headers.get("content-type")).toContain("text/html");
    expect(await document.text()).toContain("<title>Duya</title>");
    expect((await fetch(origin + "/api/activation-plan")).status).toBe(404);
    expect((await fetch(origin + "/api/workbench/kernel", { method: "POST" })).status).toBe(405);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

it("serves only the operator-selected, validated Marketplace catalog read-only", async () => {
  const directory = await mkdtemp(join(tmpdir(), "duya-web-catalog-"));
  const catalogFile = join(directory, "marketplace-v1.json");
  const server = createWebServer(directory, catalogFile);
  const catalog = {
    schemaVersion: 1, id: "duya-official", name: "Duya Official",
    plugins: [{
      id: "duya-official.presentations", version: "0.4.0", name: "Presentations", description: "Slide tools",
      publisher: "duya-official", availability: "installable", kind: "sandbox-view",
      contributions: ["skill", "ui"], readme: "# Usage",
      artifact: { path: "packages/presentations/0.4.0.json", bytes: 100, sha256: "a".repeat(64) },
    }],
  };
  try {
    await writeFile(catalogFile, JSON.stringify(catalog));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Server did not bind");
    const origin = `http://127.0.0.1:${address.port}`;
    const route = origin + "/api/marketplace/catalog";
    const result = await fetch(route);
    expect(result.ok).toBe(true);
    expect(await result.json()).toEqual(catalog);
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(result.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(result.headers.has("access-control-allow-origin")).toBe(false);
    const noBody = await fetch(route, { method: "HEAD" });
    expect(noBody.ok).toBe(true);
    expect(await noBody.text()).toBe("");
    expect((await fetch(route, { method: "POST" })).status).toBe(405);
    expect((await fetch(origin + "/api/marketplace/install", { method: "POST" })).status).toBe(405);
    expect((await fetch(route + "?source=other")).status).toBe(404);
    expect((await fetch(route, { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect((await fetch(origin + "/marketplace-v1.json")).status).toBe(404);
    expect((await fetch(origin + "/packages/presentations/0.4.0.json")).status).toBe(404);
    await writeFile(catalogFile, JSON.stringify({ ...catalog, schemaVersion: 0 }));
    const invalid = await fetch(route);
    expect(invalid.status).toBe(503);
    expect(await invalid.text()).toBe("");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
