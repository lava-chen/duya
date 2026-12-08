import { describe, expect, it, vi } from "vitest";
import type { ToolInvokeContext } from "../shared.js";
import { readTextPage } from "./read.js";

const base = { kind: "text_page", data: "text", encoding: "utf8", mode: "line",
  eof: false, start_line: 6000, end_line: 6002, offset: 380_000, bytes_read: 4,
  total_size: 448_000, next_cursor: "opaque", version: "file-v1" };

function fixture(output: unknown) {
  const invoke = vi.fn(async () => ({ output, call_id: "read" })) as unknown as ToolInvokeContext["kernel"]["invoke"];
  return { invoke };
}

describe("bounded Read contract", () => {
  it("forwards the actual line range and exposes opaque cursor without inventing a total", async () => {
    const kernel = fixture(base);
    const result = await readTextPage(kernel, {path:"/workspace/demo",startLine:6000,endLine:6002});
    expect(kernel.invoke).toHaveBeenCalledWith("/fs","read",{
      path:"/workspace/demo",text_page:expect.objectContaining({start_line:6000,end_line:6002,max_bytes:8192}),
    }, {});
    expect(result.output).toMatchObject({startLine:6000,endLine:6002,nextCursor:"opaque",version:"file-v1",eof:false});
    expect(result.output).not.toHaveProperty("totalLines");
  });
  it("rejects mixed modes, malformed bounds and ambiguous cursor before reading", async () => {
    const kernel = fixture(base);
    for (const input of [
      {startLine:4,offset:0}, {cursor:"opaque",startLine:1}, {startLine:0},
      {startLine:7,endLine:2}, {maxBytes:8193}, {offset:1.2},
    ]) {
      await expect(readTextPage(kernel,{path:"/workspace/demo",...input})).rejects.toThrow();
    }
    expect(kernel.invoke).not.toHaveBeenCalled();
  });
  it("never presents binary data or an old byte prefix as text", async () => {
    const binary = fixture({...base,encoding:"binary",data:"AA=="});
    expect((await readTextPage(binary,{path:"/workspace/data.nc"})).output).toMatchObject({encoding:"binary",data:""});
    await expect(readTextPage(fixture({data:"prefix",eof:false}),{path:"/workspace/demo"}))
      .rejects.toThrow("does not support text paging");
  });
});
