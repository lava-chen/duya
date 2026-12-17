import { expect, it, vi } from "vitest";
import type { ToolInvokeContext } from "../shared.js";
import { createDeliverFileTool, deliveredFileEntry } from "./deliver-file.js";

const tool = createDeliverFileTool();
function fixture(kind = "file", policy = "allow") {
  const stat = vi.fn(async () => ({ exists: true, kind }));
  const grants = [{ resource_pattern: "/fs", actions: ["read", "stat"], policy,
    constraints: { path_prefixes: ["/workspace"] }, revoked_at_ms: null, expires_at_ms: null }];
  const ctx = {
    workspace: { alias: "/workspace", roots: [{ path: "/code" }] },
    kernel: { actors: { capabilities: async () => grants } },
    fs: { stat },
  } as unknown as ToolInvokeContext;
  return { stat, ctx };
}

it("turns a verified workspace deliverable into an ordinary durable artifact entry", async () => {
  const { stat, ctx } = fixture();
  const result = await tool.execute({ path: "reports/results.csv" }, ctx);
  expect(stat).toHaveBeenCalledWith("/workspace/reports/results.csv", false);
  if (result.kind !== "done") throw new Error("Expected a settled tool result");
  expect(deliveredFileEntry({ ...result, toolName: "deliver_file", toolCallId: "call" })).toEqual([{
    kind: "artifacts.item", data: { kind: "artifacts.item", artifactId: "file:reports/results.csv", artifactKind: "file", path: "reports/results.csv" },
  }]);
  expect(deliveredFileEntry({ ...result, toolName: "bash", toolCallId: "call" })).toEqual([]);
});

it.each(["../outside", "/private/file", ".duya/artifacts/log", "dir/.git/config", "http://example.com", "safe\\..\\escape"])("rejects non-deliverable path %s without a filesystem call", async path => {
  const { stat, ctx } = fixture();
  expect(await tool.execute({ path }, ctx)).toMatchObject({ ok: false });
  expect(stat).not.toHaveBeenCalled();
});

it("rejects approval-only files and non-regular paths", async () => {
  const blocked = fixture("file", "ask");
  expect(await tool.execute({ path: "file.md" }, blocked.ctx)).toMatchObject({ ok: false });
  expect(blocked.stat).not.toHaveBeenCalled();
  expect(await tool.execute({ path: "folder" }, fixture("dir").ctx)).toMatchObject({ ok: false });
  expect(await tool.execute({ path: "link" }, fixture("symlink").ctx)).toMatchObject({ ok: false });
});
