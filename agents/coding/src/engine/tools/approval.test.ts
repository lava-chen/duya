import { describe, expect, it } from "vitest";
import type { ToolInvokeContext } from "../shared.js";
import { createGlobTool } from "./glob.js";
import { createGrepTool } from "./grep.js";

describe("composite read approvals", () => {
  it.each(["glob", "grep"])("%s uses stable nonempty keys and resumes a pending read", async (name) => {
    let approve!: () => void;
    let notify!: () => void;
    const admitted = new Promise<void>((resolve) => { notify = resolve; });
    const approval = new Promise<void>((resolve) => { approve = resolve; });
    const calls: Array<{ action: string; key: string }> = [];
    const ctx = {
      idempotencyKey: "tool:turn:call",
      kernel: {
        async invoke(_resource: string, action: string, args: { path: string }, options: { idempotencyKey: string }) {
          calls.push({ action, key: options.idempotencyKey });
          if (calls.length === 1) {
            notify();
            await approval;
          }
          if (action === "readdir") return { output: { entries: [{ name: "test.txt", kind: "file" }] } };
          return { output: { kind: "text_page", mode: "byte", encoding: "utf8", offset: 0, version: "v1", scanned_bytes: 6, eof: true, data: "needle" } };
        },
      },
    } as unknown as ToolInvokeContext;
    const tool = name === "glob" ? createGlobTool() : createGrepTool();
    const pending = tool.execute(name === "glob" ? { pattern: "*.txt" } : { query: "needle" }, ctx);
    await admitted;
    expect(calls[0]?.key).toMatch(/^tool:turn:call:sub:/);
    approve();
    const result = await pending;
    expect(result.kind).toBe("done");
    if (result.kind === "done") expect(result.ok).toBe(true);
    expect(calls.every((call) => Boolean(call.key))).toBe(true);
  });
});
