#!/usr/bin/env node
/**
 * Minimal P1 verification harness using `@duya/harness-sdk`.
 * Executes commands sent via inbox and commits structured result events:
 * - `process_run`: invokes `/process` (`run`)
 * - `net_http`: invokes `/net` (`http`)
 * - `model_stream`: invokes `/models/default` (`complete`, `stream: true`)
 * - `mcp_discover_and_call`: calls `listResources("/ext/mcp/")` and invokes `/ext/mcp/demo/math_add`
 */
import { connectHarness } from "../sdks/typescript/packages/harness-sdk/index.mjs";

const kernel = await connectHarness();
const boot = await kernel.bootstrap();
let cpSeq = boot.checkpoint?.cp_seq ?? 0;

while (true) {
  const msg = await kernel.receive({ timeoutMs: 10_000 });
  if (!msg) {
    const p = await kernel.park({ expectedCheckpointSeq: cpSeq, ackedSeqs: [] });
    if (p.parked) {
      await kernel.close();
      process.exit(0);
    }
    cpSeq = p.cp_seq;
    continue;
  }

  const p = msg.payload ?? {};
  const tag = p.tag ?? p.cmd ?? "unknown";
  let resultPayload;

  try {
    const idempotencyKey = `p1-${tag}-${msg.seq}`;
    if (p.cmd === "process_run") {
      const res = await kernel.invoke(
        "/process",
        "run",
        {
          program: p.command,
          args: p.args ?? [],
          cwd: p.cwd ?? "/workspace",
          timeout_ms: p.timeout_ms ?? 5000,
        },
        { idempotencyKey },
      );
      resultPayload = { tag, ok: true, output: res.output };
    } else if (p.cmd === "net_http") {
      const res = await kernel.invoke(
        "/net",
        "http",
        {
          method: p.method ?? "GET",
          url: p.url,
          headers: p.headers ?? {},
          body: p.body ?? null,
          timeout_ms: p.timeout_ms ?? 5000,
        },
        { idempotencyKey },
      );
      resultPayload = { tag, ok: true, output: res.output };
    } else if (p.cmd === "model_stream") {
      const deltas = [];
      const res = await kernel.invoke(
        p.resource ?? "/models/default",
        "complete",
        { prompt: p.prompt ?? "hello" },
        {
          idempotencyKey,
          stream: true,
          onDelta: (d) => deltas.push(d),
        },
      );
      resultPayload = { tag, ok: true, output: res.output, deltas };
    } else if (p.cmd === "mcp_discover_and_call") {
      const resources = await kernel.listResources(p.prefix ?? "/ext/mcp/");
      const res = await kernel.invoke(p.resource, "call", p.args ?? {}, { idempotencyKey });
      resultPayload = { tag, ok: true, resources, output: res.output };
    } else {
      resultPayload = { tag, ok: false, code: "UNKNOWN_CMD", message: `unknown cmd ${p.cmd}` };
    }
  } catch (err) {
    resultPayload = {
      tag,
      ok: false,
      code: err.code ?? "ERROR",
      message: String(err.message ?? err),
    };
  }

  const c = await kernel.commit({
    expectedCheckpointSeq: cpSeq,
    ackedSeqs: [msg.seq],
    events: [{ event_type: "p1.result", payload: resultPayload }],
  });
  cpSeq = c.cp_seq;
}
