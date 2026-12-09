import { describe, expect, it, vi } from "vitest";
import type { StateEntryRecord } from "@duya-ai/protocol";
import type { CodingControlState } from "../../protocol.js";
import { MAX_VIEW_IMAGE_BYTES, VIEW_IMAGE_TOOL } from "../../wire/view-image.js";
import { projectCodingMessages } from "../context/projector.js";
import { applyCodingOutputLimit } from "./output-limit.js";
import type { ToolInvokeContext, RuntimeHandle } from "../shared.js";
import { createViewImageTool } from "./view-image.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAFElEQVR4nGNk0PjAwMDAxMDAgKAAFCwBHofLL1MAAAAASUVORK5CYII=", "base64");
const reply = (data: Buffer, eof = true, total_size = data.length) => ({
  call_id: "read", trap_id: null, effect_status: "confirmed" as const,
  output: { data: data.toString("base64"), encoding: "base64", bytes_read: data.length, total_size, eof },
});
const fixture = () => {
  const invoke = vi.fn().mockResolvedValue(reply(PNG));
  const context = { kernel: { invoke }, idempotencyKey: "tool_1", mounts: [{ virtual_path: "/workspace", mode: "read_only" }] } as unknown as ToolInvokeContext;
  const tool = createViewImageTool();
  return { invoke, context, tool, run: (path: string) => tool.execute({ path }, context) };
};

function entry(seq: number, data: unknown): StateEntryRecord {
  return { entry_id: "id" + seq, entry_seq: seq, kind: (data as { kind: string }).kind, data } as StateEntryRecord;
}

describe("view_image", () => {
  it("uses a bounded read-only Kernel call, validating bytes instead of file suffix", async () => {
    const { run, invoke } = fixture();
    const result = await run("/workspace/wrong-extension.txt");
    expect(result).toMatchObject({ kind: "done", ok: true, output: {
      kind: "coding.view_image", bytes: PNG.length, mimeType: "image/png", width: 2, height: 3,
    } });
    expect(invoke).toHaveBeenCalledExactlyOnceWith("/fs", "read", {
      path: "/workspace/wrong-extension.txt", max_bytes: MAX_VIEW_IMAGE_BYTES, encoding: "base64",
    }, expect.objectContaining({ onTrap: "return_pending", idempotencyKey: "tool_1:image" }));
  });

  it.each([
    ["image/jpeg", "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAADAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDzKiiiv18+fP/Z"],
    ["image/webp", "UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoCAAMAAUAmJaACdLoB+AADsAD++Op//5Nl8gP+QH/8my/+QXq3zbGgAAA="],
  ])("identifies a non-PNG raster from its bytes: %s", async (mimeType, base64) => {
    const { run, invoke } = fixture();
    invoke.mockResolvedValueOnce(reply(Buffer.from(base64, "base64")));
    expect(await run("/workspace/no-extension")).toMatchObject({
      ok: true, output: { mimeType, width: 2, height: 3 },
    });
  });

  it.each(["https://example.org/a.png", "/workspace/../secret.png", "/workspace_other/secret.png", "//remote/share/image.png"])("rejects %s before reading", async (path) => {
    const { run, invoke } = fixture();
    expect(await run(path)).toMatchObject({ kind: "done", ok: false });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("does not send unauthorized, partial, oversized, bogus, or huge-dimension images", async () => {
    const { run, invoke } = fixture();
    const huge = Buffer.from(PNG);
    huge.writeUInt32BE(99999, 16);
    invoke.mockRejectedValueOnce(new Error("permission denied"))
      .mockResolvedValueOnce(reply(PNG, false, MAX_VIEW_IMAGE_BYTES + 1))
      .mockResolvedValueOnce(reply(PNG, true, PNG.length + 1))
      .mockResolvedValueOnce(reply(Buffer.from("<svg/>")))
      .mockResolvedValueOnce(reply(huge));
    for (const error of [/permission denied/, /512 KiB/, /incomplete/, /Unsupported/, /dimensions/]) {
      expect(await run("/workspace/a.png")).toMatchObject({ kind: "done", ok: false, output: null, error: expect.stringMatching(error) });
    }
  });

  it("parks on a Kernel approval and validates the resumed reply", async () => {
    const { run, invoke, tool } = fixture();
    invoke.mockResolvedValueOnce({ call_id: "pending", trap_id: "trap_1", effect_status: "trap_pending", output: null });
    expect(await run("/workspace/a.png")).toMatchObject({ kind: "trap_pending", trapId: "trap_1", idempotencyKey: "tool_1:image" });
    expect(tool.normalizeTrapResult?.(reply(PNG))).toMatchObject({ ok: true });
    expect(tool.normalizeTrapResult?.(reply(Buffer.from("not an image")))).toMatchObject({ ok: false });
  });

  it("limits one tool batch to two images without reading any excess file", async () => {
    const { context, tool, invoke } = fixture();
    const outcome = await tool.execute({ path: "/workspace/a.png" }, {
      ...context, toolCallId: "three", controlState: {
        pendingToolCalls: ["one", "two", "three"].map(toolCallId => ({ toolCallId, toolName: VIEW_IMAGE_TOOL })),
      } as CodingControlState,
    });
    expect(outcome).toMatchObject({ kind: "done", ok: false, error: expect.stringContaining("two images") });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("delivers real image blocks after the entire tool-result pair sequence, not as Base64 text", async () => {
    const { run } = fixture();
    const outcome = await run("/workspace/a.png");
    if (outcome.kind !== "done" || !outcome.ok) throw new Error("missing fixture");
    const result = { toolCallId: "img", toolName: VIEW_IMAGE_TOOL, ok: true, output: outcome.output };
    const imageResult = entry(3, { kind: "conversation.tool_result", ...result });
    const entries = [
      entry(1, { kind: "conversation.user_msg", content: [{ type: "text", text: "Read the figure" }] }),
      entry(2, { kind: "conversation.assistant_turn", content: [
        { type: "tool_use", id: "img", name: VIEW_IMAGE_TOOL, input: { path: "/workspace/a.png" } },
        { type: "tool_use", id: "text", name: "read", input: { path: "/workspace/test.txt" } },
      ] }),
      imageResult,
      entry(4, { kind: "conversation.tool_result", toolCallId: "text", toolName: "read", ok: true, output: "README" }),
    ];
    const blocks = projectCodingMessages(entries).at(-1)?.content ?? [];
    expect(blocks.map(block => block.type)).toEqual(["tool_result", "tool_result", "text", "image"]);
    expect(blocks.at(-1)).toEqual({ type: "image", mimeType: "image/png", url: "data:image/png;base64," + PNG.toString("base64") });
    expect(JSON.stringify(blocks.slice(0, -1))).not.toContain(PNG.toString("base64"));
    expect(JSON.stringify(projectCodingMessages(entries, { historyOnly: true }))).not.toContain("data:image/");
    expect(JSON.stringify(projectCodingMessages([...entries,
      entry(5, { kind: "conversation.user_msg", content: [{ type: "text", text: "Unrelated next turn" }] }),
    ]))).not.toContain("data:image/");
    expect(await applyCodingOutputLimit(result, {} as RuntimeHandle<CodingControlState>, { maxInlineTokens: 1 })).toBe(result);
  });
});
