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
