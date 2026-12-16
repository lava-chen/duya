import { createServer } from "node:http";
import { once } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { requireModelEndpoint } from "../../transport/required-model-endpoint.js";

describe("Kernel-required model endpoints", () => {
  it("blocks adapter URL changes before starting a fetch", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response());
    const base = "https://localhost:19399/runtime/v1";
    const checked = requireModelEndpoint(base, base, fetchImpl);
    expect(() => checked("https://localhost:19399/runtime/v1-malicious/chat/completions")).toThrow("required local service endpoint");
    expect(() => checked("https://different.test/runtime/v1/chat/completions")).toThrow("required local service endpoint");
    expect(fetchImpl).not.toHaveBeenCalled();
    await checked(new URL(`${base}/chat/completions`), { redirect: "follow" });
    expect(fetchImpl).toHaveBeenCalledWith(new URL(`${base}/chat/completions`), { redirect: "error" });
  });

  it("does not follow a real local HTTP redirect", async () => {
    let hits = 0;
    const server = createServer((_req, res) => {
      hits++;
      res.writeHead(307, { location: "/v1/other" }).end();
    });
    server.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("No test TCP port");
      const base = `http://127.0.0.1:${addr.port}/v1`;
      const checked = requireModelEndpoint(base, base);
      await expect(checked(`${base}/chat/completions`, { method: "POST", body: "fixture" })).rejects.toThrow();
      expect(hits).toBe(1);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  });
});
