import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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

it("serves only verified skill documents through the read-only preview route", async () => {
  const dir = await mkdtemp(join(tmpdir(), "duya-web-skill-"));
  const catalogFile = join(dir, "marketplace-v1.json");
  const server = createWebServer(dir, catalogFile);
  const id = "duya-official.pdf", version = "0.3.0";
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  const md = "# PDF preview";
  const index = JSON.stringify({ schemaVersion: 1,
    manifest: { schemaVersion: 1, id, version, name: "PDF", assets: { skillsDir: "skills" }, marketplace: { publisher: "duya-official", kind: "skill-pack" } },
    files: [{ path: "skills/pdf/SKILL.md", source: "docs/pdf.md", bytes: Buffer.byteLength(md), sha256: hash(md) }],
  });
  try {
    await mkdir(join(dir, "docs"));
    await writeFile(join(dir, "docs/pdf.md"), md);
    await writeFile(join(dir, "docs/index.json"), index);
    await writeFile(catalogFile, JSON.stringify({ schemaVersion: 1, id: "duya-official", name: "Official",
      plugins: [{ id, version, name: "PDF", description: "PDF skill", publisher: "duya-official", kind: "skill-pack", availability: "installable",
        artifact: { path: "docs/index.json", bytes: Buffer.byteLength(index), sha256: hash(index) } }],
    }));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Server did not bind");
    const url = `http://127.0.0.1:${address.port}/api/marketplace/skills?id=${id}&version=${version}`;
    expect(await (await fetch(url)).json()).toEqual({ items: [{ key: "pdf", name: "pdf", description: "" }], total: 1 });
    expect(await (await fetch(url + "&offset=1")).json()).toEqual({ items: [], total: 1 });
    const remote = await fetch(url + "&skill=pdf");
    expect(remote.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(await remote.json()).toEqual(md);
    expect((await fetch(url + "&skill=..%2Fpdf")).status).toBe(400);
    expect((await fetch(url + "&source=https://example.com")).status).toBe(400);
    expect((await fetch(url, { method: "POST" })).status).toBe(405);
    expect((await fetch(url, { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});


it("reads the official v4 catalog first and falls back v3, v2, v1 only on 404", async () => {
  const directory = await mkdtemp(join(tmpdir(), "duya-web-catalog-v4-"));
  const catalog = { schemaVersion: 1, id: "duya-official", name: "Duya Official", plugins: [] };
  const requested: string[] = [];
  const realFetch = globalThis.fetch;
  const savedFile = process.env.DUYA_MARKETPLACE_CATALOG_FILE;
  delete process.env.DUYA_MARKETPLACE_CATALOG_FILE;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("raw.githubusercontent.com")) {
      requested.push(url);
      if (!url.endsWith("marketplace-v1.json")) return new Response("missing", { status: 404 });
      return Response.json(catalog);
    }
    return realFetch(input, init);
  }) as typeof fetch;
  const server = createWebServer(directory);
  try {
    await writeFile(join(directory, "index.html"), "<title>Duya</title>");
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Server did not bind");
    const result = await realFetch(`http://127.0.0.1:${address.port}/api/marketplace/catalog`);
    expect(result.ok).toBe(true);
    expect(await result.json()).toEqual(catalog);
    expect(requested.map(url => url.split("/").pop())).toEqual(["marketplace-v4.json", "marketplace-v3.json", "marketplace-v2.json", "marketplace-v1.json"]);
  } finally {
    globalThis.fetch = realFetch;
    if (savedFile !== undefined) process.env.DUYA_MARKETPLACE_CATALOG_FILE = savedFile;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
