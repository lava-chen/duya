import { describe, expect, it, vi } from "vitest";
import { runSelectionEdit } from "./selection-edit.js";
import type { SelectionEditEvent } from "../protocol.js";

function makeEvent(overrides: Partial<SelectionEditEvent> = {}): SelectionEditEvent {
  return {
    type: "editor.selection_edit",
    request_id: "00000000-0000-4000-8000-000000000001",
    doc_id: "doc-1",
    rev: 3,
    title: "概率输出头",
    selected_text: "参数 \\$q_j^{(0)}\\$ 表示基础特征。",
    instruction: "把$里的改成公式",
    protected_terms: ["CSGD"],
    ...overrides,
  };
}

describe("runSelectionEdit", () => {
  it("returns validated replacement and sanitized single-line summary", async () => {
    const request = vi.fn(async () => ({
      replacement: "参数 $q_j^{(0)}$ 表示基础特征。",
      summary: "已将选中内容中的\n转义美元符号格式改为公式。\u0007",
    }));
    const controller = new AbortController();
    const result = await runSelectionEdit(makeEvent(), request, controller.signal);

    expect(result).toEqual({
      request_id: "00000000-0000-4000-8000-000000000001",
      replacement: "参数 $q_j^{(0)}$ 表示基础特征。",
      summary: "已将选中内容中的 转义美元符号格式改为公式。",
    });
    expect(request).toHaveBeenCalledTimes(1);
    const callArg = request.mock.calls[0][0];
    expect(JSON.parse(callArg.text)).toMatchObject({
      instruction: "把$里的改成公式",
      selected_text: "参数 \\$q_j^{(0)}\\$ 表示基础特征。",
    });
  });

  it("handles invalid model responses and request errors without throwing", async () => {
    const controller = new AbortController();
    const badResult = await runSelectionEdit(
      makeEvent(),
      async () => ({ wrong: true }),
      controller.signal,
    );
    expect(badResult).toEqual({
      request_id: "00000000-0000-4000-8000-000000000001",
      error: "Invalid AI edit response",
    });

    const failedResult = await runSelectionEdit(
      makeEvent(),
      async () => { throw new Error("upstream down"); },
      controller.signal,
    );
    expect(failedResult).toEqual({
      request_id: "00000000-0000-4000-8000-000000000001",
      unavailable: true,
      error: "upstream down",
    });
  });

  it("respects abort signals", async () => {
    const controller = new AbortController();
    controller.abort();
    const request = vi.fn();
    const result = await runSelectionEdit(makeEvent(), request, controller.signal);
    expect(result).toEqual({
      request_id: "00000000-0000-4000-8000-000000000001",
      unavailable: true,
    });
    expect(request).not.toHaveBeenCalled();
  });
});
