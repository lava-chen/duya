#!/usr/bin/env node
/**
 * Out-of-process UDS NDJSON ResourceProvider implementing:
 * - `/models/mock` (`complete`): streams 3 Delta chunks + returns usage totals.
 * - `/ext/mock/echo` (`call`): echoes args, supports `delay_ms` for CANCEL/crash tests.
 */
import net from "node:net";
import fs from "node:fs";

const socketPath = process.argv[2];
if (!socketPath) {
  console.error("usage: node server.mjs <unix-socket-path>");
  process.exit(1);
}
try {
  fs.unlinkSync(socketPath);
} catch {}

let invokeCount = 0;

const server = net.createServer((sock) => {
  sock.setEncoding("utf8");
  let buf = "";
  const activeTimers = new Map();

  sock.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        continue;
      }
      if (frame.frame !== "call") continue;

      if (frame.op === "provider.cancel") {
        const target = frame.payload?.target_call_id;
        const t = activeTimers.get(target);
        if (t) {
          clearTimeout(t);
          activeTimers.delete(target);
        }
        continue;
      }

      if (frame.op === "provider.invoke") {
        const { resource, action, args, stream } = frame.payload;
        invokeCount += 1;

        if (resource === "/models/mock" && action === "complete") {
          const prompt = String(args?.prompt ?? "");
          const chunks = ["[mock:", prompt.slice(0, 24), ":done]"];
          if (stream) {
            chunks.forEach((c, idx) => {
              sock.write(
                `${JSON.stringify({
                  frame: "push",
                  kind: "delta",
                  actor_id: "provider",
                  call_id: frame.id,
                  chunk_index: idx,
                  data: { token: c },
                })}\n`,
              );
            });
          }
          sock.write(
            `${JSON.stringify({
              frame: "reply",
              id: frame.id,
              ok: true,
              result: {
                output: { text: chunks.join(""), invoke_count: invokeCount },
                usage: {
                  input_tokens: 10,
                  output_tokens: 15,
                  cost_micros_usd: 25,
                  invocations: 1,
                  read_bytes: 0,
                },
              },
            })}\n`,
          );
        } else if (resource === "/ext/mock/echo" && action === "call") {
          const delayMs = Number(args?.delay_ms ?? 0);
          const finish = () => {
            activeTimers.delete(frame.id);
            if (!sock.destroyed) {
              sock.write(
                `${JSON.stringify({
                  frame: "reply",
                  id: frame.id,
                  ok: true,
                  result: {
                    output: { echoed: args, invoke_count: invokeCount },
                    usage: {
                      input_tokens: 0,
                      output_tokens: 0,
                      cost_micros_usd: 5,
                      invocations: 1,
                      read_bytes: 0,
                    },
                  },
                })}\n`,
              );
            }
          };
          if (delayMs > 0) {
            const t = setTimeout(finish, delayMs);
            activeTimers.set(frame.id, t);
          } else {
            finish();
          }
        } else {
          sock.write(
            `${JSON.stringify({
              frame: "reply",
              id: frame.id,
              ok: false,
              error: {
                code: "RESOURCE_NOT_FOUND",
                message: `unknown mock provider resource ${resource}:${action}`,
                retryable: false,
              },
            })}\n`,
          );
        }
      }
    }
  });

  sock.on("close", () => {
    for (const t of activeTimers.values()) clearTimeout(t);
    activeTimers.clear();
  });
});

server.listen(socketPath, () => {
  console.error(`mock-provider listening on ${socketPath}`);
});

process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
});
