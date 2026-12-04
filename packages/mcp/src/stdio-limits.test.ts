import { describe, expect, it, vi } from "vitest";
import { StdioTransport } from "./index.js";

/**
 * Spawns a stdio server that emits a single newline-delimited message larger than the 8 MiB cap.
 * The transport must close rather than buffer without bound or silently truncate (truncation
 * would desynchronise JSON-RPC framing for every later message).
 */
describe("StdioTransport size limits", () => {
  it("closes the transport when a single line exceeds the 8 MiB cap", async () => {
    const transport = new StdioTransport({
      serverId: "flooder",
      config: {
        type: "stdio",
        command: process.execPath,
        args: [
          "-e",
          `process.stdout.write("x".repeat(9 * 1024 * 1024)); setInterval(() => {}, 1000);`,
        ],
      },
    });

    const closeReasons: string[] = [];
    await transport.start({
      onMessage: () => {},
      onError: () => {},
      onClose: (reason) => closeReasons.push(reason ?? "closed"),
    });

    const closed = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 8000);
      timer.unref?.();
      const check = setInterval(() => {
        if (closeReasons.length > 0) {
          clearInterval(check);
          clearTimeout(timer);
          resolve();
        }
      }, 25);
      check.unref?.();
    });

    await closed;
    expect(closeReasons.length).toBeGreaterThan(0);

    // Further writes must be rejected rather than silently accepted.
    await expect(
      transport.send({ jsonrpc: "2.0", id: 1, method: "ping", params: {} }),
    ).rejects.toMatchObject({ code: "transport_error" });

    await transport.close();
  }, 20_000);

  it("accepts a line at the byte limit followed by another frame", async () => {
    const transport = new StdioTransport({
      serverId: "boundary",
      config: {
        type: "stdio",
        command: process.execPath,
        args: ["-e", `
          const first = JSON.stringify({ jsonrpc: "2.0", id: 1, result: "✓" });
          const next = JSON.stringify({ jsonrpc: "2.0", id: 2, result: true });
          const padding = " ".repeat(8 * 1024 * 1024 - Buffer.byteLength(first));
          process.stdout.write(first + padding + "\\n" + next + "\\n");
          setInterval(() => {}, 1000);
        `],
      },
    });
    const messages: unknown[] = [];
    try {
      await transport.start({
        onMessage: (m) => messages.push(m),
        onError: () => {},
        onClose: () => {},
      });
      await vi.waitFor(() => expect(messages).toEqual([
        { jsonrpc: "2.0", id: 1, result: "✓" },
        { jsonrpc: "2.0", id: 2, result: true },
      ]), { timeout: 5000 });
    } finally {
      await transport.close();
    }
  }, 10_000);

  it("still parses normal newline-delimited messages", async () => {
    const transport = new StdioTransport({
      serverId: "normal",
      config: {
        type: "stdio",
        command: process.execPath,
        args: [
          "-e",
          `process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }) + "\\n");`,
        ],
      },
    });

    const messages: unknown[] = [];
    await transport.start({
      onMessage: (m) => messages.push(m),
      onError: () => {},
      onClose: () => {},
    });

    await new Promise((r) => setTimeout(r, 400));
    expect(messages).toEqual([{ jsonrpc: "2.0", id: 1, result: { ok: true } }]);

    await transport.close();
  }, 10_000);
});
