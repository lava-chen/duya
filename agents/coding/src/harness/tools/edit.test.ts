import { describe, expect, it, vi } from "vitest";
import type { ToolInvokeContext } from "@duya/harness";
import { createEditTool } from "./edit.js";

const path = "/workspace/test.txt";
const data = "before old after\r\n";
const bytes = Buffer.byteLength(data);
const input = { path, oldText: "old", newText: "$&" + "$" + "1" };

function fixture(readOutput: Record<string, unknown> = {}, write = vi.fn(async () => ({
  call_id: "write",
  output: { etag: "new" },
}))) {
  const read = vi.fn(async () => ({
    call_id: "read",
    output: { data, encoding: "utf8", eof: true, total_size: bytes, bytes_read: bytes, etag: "original", ...readOutput },
  }));
  const invoke = vi.fn(async (_resource: string, action: string) => action === "read" ? read() : write());
  const ctx = { idempotencyKey: "edit-test", kernel: { invoke } } as unknown as ToolInvokeContext;
  return { ctx, invoke, write };
}

describe("coding edit", () => {
  it("writes the replacement literally, preserving surrounding bytes, with a version precondition", async () => {
    const { ctx, invoke } = fixture();
    expect(await createEditTool().execute(input, ctx)).toMatchObject({ kind: "done", ok: true });
    expect(invoke).toHaveBeenNthCalledWith(2, "/fs", "write", {
      path,
      data: "before $&$1 after\r\n",
      encoding: "utf8",
      create_parents: false,
      precondition: { mode: "if_match", etag: "original" },
    }, expect.objectContaining({ idempotencyKey: "edit-test", onTrap: "return_pending" }));
  });

  it.each([
    [{ eof: false, total_size: bytes + 10 }, "complete file content"],
    [{ bytes_read: bytes + 1 }, "complete file content"],
    [{ encoding: "base64" }, "not UTF-8"],
    [{ etag: null }, "ETag"],
  ])("does not write when the read result is unsafe: %j", async (readOutput, error) => {
    const { ctx, invoke, write } = fixture(readOutput);
    expect(await createEditTool().execute(input, ctx)).toMatchObject({
      kind: "done",
      ok: false,
      callId: "read",
      error: expect.stringContaining(error),
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });

  it("surfaces a concurrent version conflict without retrying with an unconditional write", async () => {
    const write = vi.fn(async () => {
      throw Object.assign(new Error("etag mismatch"), { code: "VERSION_CONFLICT", callId: "write" });
    });
    const { ctx, invoke } = fixture({}, write);
    expect(await createEditTool().execute(input, ctx)).toEqual({
      kind: "done", ok: false, callId: "write", output: null, error: "etag mismatch",
    });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledTimes(1);
  });
});
