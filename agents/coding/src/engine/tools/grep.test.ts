import { describe, expect, it } from "vitest";
import { createGrepTool, searchWorkspace } from "./grep.js";
import { invalidateSearchProgress } from "./search-progress.js";
import type { ToolInvokeContext } from "../shared.js";

type Entry = {name: string; kind: string};
type Files = Record<string, string | string[] | Error>;
function fixture(files: Files, dirs: Record<string, Entry[][]> = {}) {
  const calls: {action: string; path: string; cursor?: string; key?: string}[] = [];
  return {
    calls,
    kernel: { async invoke(resource: string, action: string, args: unknown, options?: {idempotencyKey?: string}) {
      expect(resource).toBe("/fs");
      const {path, cursor, text_page} = args as {path: string; cursor?: string; text_page?: {cursor?: string}};
      calls.push({action, path, cursor: cursor ?? text_page?.cursor, key: options?.idempotencyKey});
      if (action === "readdir") {
        if (!dirs[path]) throw new Error("ENOTDIR");
        const page = Number(cursor ?? 0);
        return {output: {entries: dirs[path]![page], scan_version:"v1", next_cursor: page + 1 < dirs[path]!.length ? String(page + 1) : null}};
      }
      expect(action).toBe("read");
      const file = files[path];
      if (typeof file === "undefined" || file instanceof Error) throw file ?? new Error("Missing file");
      const chunks = typeof file === "string" ? [file] : file;
      const n = Number(text_page?.cursor ?? 0);
      const data = chunks[n]!;
      const eof = n === chunks.length - 1;
      return {output: {kind: "text_page", mode: "byte", version: "v1", eof, data: data.includes("\0") ? "" : data,
        scanned_bytes: Buffer.byteLength(data), offset: Buffer.byteLength(chunks.slice(0,n).join("")),
        encoding: data.includes("\0") ? "binary" : "utf8", ...(!eof ? {next_cursor: String(n+1)} : {})}};
    }} as unknown as Parameters<typeof searchWorkspace>[0],
  };
}
const file = (name: string): Entry => ({name,kind:"file"});

describe("shared workspace content search", () => {
  it("reports an incomplete scan and finds the target by changing to its relative source directory", async () => {
    const root = "/repo/duya";
    const packages = root + "/packages";
    const coding = root + "/agents/coding/src";
    const f = fixture({
      [packages + "/generated.js"]: [...Array.from({length: 170}, () => "x".repeat(24 * 1024)), "x".repeat(16 * 1024), "x"],
      [coding + "/compaction.ts"]: "const conversation_history = oldTranscript;",
    }, {
      [root]: [[{name:"packages",kind:"dir"},{name:"agents",kind:"dir"}]],
      [packages]: [[file("generated.js")]],
      [coding]: [[file("compaction.ts")]],
    });
    const partial = await searchWorkspace(f.kernel, {query:"conversation_history",glob:"packages/**/*"}, {defaultRoot:root});
    expect(partial).toMatchObject({matches:[],partial:true,reasons:expect.arrayContaining(["line_too_long","file_budget"]),
      nextStep: expect.stringContaining("Do not repeat this scan unchanged")});
    f.calls.length = 0;
    const input = {path:"agents/coding/src",query:"conversation_history",glob:"*.ts",mode:"files"};
    expect(await searchWorkspace(f.kernel, input, {defaultRoot:root})).toMatchObject({
      matches:[{path:coding + "/compaction.ts"}],partial:false,scannedFiles:1,
    });
    expect(f.calls.map(call => call.path)).toEqual([coding,coding + "/compaction.ts"]);
  });
  it("avoids repeated budget-limited I/O in one turn without blocking changed queries or paths", async () => {
    const root = "/repo";
    const f = fixture({"/repo/src/generated.ts": ["x".repeat(24 * 1024), "x".repeat(24 * 1024),
      "x".repeat(24 * 1024), "x".repeat(24 * 1024), "x".repeat(24 * 1024), "x".repeat(24 * 1024)],
      "/repo/source/actual.ts":"needle"}, {
      "/repo/src": [[file("generated.ts")]], "/repo/source": [[file("actual.ts")]],
    });
    const tool = createGrepTool(root);
    const execute = (input: Record<string, unknown>, activeTurnId = "turn-1") =>
      tool.execute(input, {kernel: f.kernel, actorId:"actor", controlState:{activeTurnId}, idempotencyKey:"test"} as never);
    await expect(execute({query:"needle",path:"./src/",glob:"./*.ts"})).resolves.toMatchObject({
      ok:true,output:{matches:[],partial:true,reasons:["line_too_long"]},
    });
    f.calls.length = 0;
    await expect(execute({query:"needle",path:"/repo/src",glob:"*.ts",isRegex:false,caseSensitive:true,mode:"lines",maxMatches:40}))
      .resolves.toMatchObject({ok:true,output:{matches:[],partial:true,skippedRepeat:true,scannedFiles:0,scannedBytes:0}});
    expect(f.calls).toHaveLength(0);
    await expect(execute({query:"another",path:"src",glob:"*.ts"})).resolves.toMatchObject({
      ok:true,output:{nextStep:expect.stringContaining("Different searches")},
    });
    expect(f.calls.length).toBeGreaterThan(0);
    await expect(execute({query:"needle",path:"source",glob:"*.ts"})).resolves.toMatchObject({
      ok:true,output:{matches:[{path:"/repo/source/actual.ts"}],partial:false},
    });
    invalidateSearchProgress(f.kernel as ToolInvokeContext["kernel"]);
    await expect(execute({query:"needle",path:"src",glob:"*.ts"})).resolves.not.toMatchObject({
      output:{skippedRepeat:true},
    });
    await expect(execute({query:"needle",path:"src",glob:"*.ts"},"turn-2")).resolves.not.toMatchObject({
      output:{skippedRepeat:true},
    });
  });
  it.each(["../outside", "src/../outside", "C:\\outside", "src\\native", ""])("rejects invalid relative path %j before Kernel access", async path => {
    const f = fixture({});
    await expect(searchWorkspace(f.kernel, {path,query:"needle"})).rejects.toThrow("workspace-relative");
    expect(f.calls).toEqual([]);
  });
  it("does not grant access to a relative path denied by Kernel", async () => {
    const f = fixture({"/workspace/denied": new Error("capability denied")}, {"/workspace/allowed": [[]]});
    await expect(searchWorkspace(f.kernel, {path:"denied",query:"needle"})).rejects.toThrow("capability denied");
    expect(f.calls.map(call => call.path)).toEqual(["/workspace/denied","/workspace/denied"]);
  });

  it("pages directory and file results and joins a match spanning pages", async () => {
    const f = fixture({"/workspace/later.ts":["first\r\n" + "界".repeat(1000)+"NE", "EDLE\r\n"]},
      {"/workspace":[[],[file("later.ts")]]});
    const out = await searchWorkspace(f.kernel,{query:"NEEDLE"},{idempotencyKey:"turn:1"});
    expect(out.partial).toBe(false);
    expect(out.matches).toEqual([expect.objectContaining({path:"/workspace/later.ts",line:2,snippetTruncated:true})]);
    expect(out.matches[0]?.text).toMatch(/….*NEEDLE$/);
    expect(f.calls.map(c=>c.cursor)).toEqual([undefined,"1",undefined,"1"]);
    expect(new Set(f.calls.map(c=>c.key)).size).toBe(4);
  });
  it("uses an actual extra match to distinguish the cap from a complete result", async () => {
    const f = fixture({"/workspace/a":["one needle\n", "two needle\n"]});
    expect(await searchWorkspace(f.kernel,{path:"/workspace/a",query:"needle",maxMatches:2})).toMatchObject({partial:false});
    expect(await searchWorkspace(f.kernel,{path:"/workspace/a",query:"needle",maxMatches:1})).toMatchObject({partial:true,reasons:["match_limit"]});
  });
  it("caps escaped JSON bytes without deleting the output envelope", async () => {
    const f = fixture({"/workspace/a": '"\\界'.repeat(70).concat(" needle\n").repeat(19)});
    expect((await searchWorkspace(f.kernel,{path:"/workspace/a",query:"needle",maxMatches:100})).reasons).toEqual(["output_budget"]);
    const out = await searchWorkspace(f.kernel,{path:"/workspace/a",query:"needle",maxMatches:100});
    expect(out.matches.length).toBeGreaterThan(1);
    expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThanOrEqual(8192);
  });
  it("skips binary and links, flags unreadable files instead of claiming empty", async () => {
    const f = fixture({"/workspace/bin":["needle\n", "\0"],"/workspace/denied":new Error("denied")},
      {"/workspace":[[file("bin"),{name:"link",kind:"other"},file("denied")]]});
    expect(await searchWorkspace(f.kernel,{query:"needle"})).toMatchObject({matches:[],partial:true,binaryFiles:1,reasons:["unreadable"]});
    expect(f.calls.some(c=>c.path.endsWith("/link"))).toBe(false);
    await expect(searchWorkspace(f.kernel,{path:"/workspace/denied",query:"needle"})).rejects.toThrow("denied");
  });
  it("supports literal punctuation and regex in a worker", async () => {
    const f = fixture({"/workspace/a":"ABC[.ED]\nno\n"});
    expect((await searchWorkspace(f.kernel,{path:"/workspace/a",query:"abc[.ed]",caseSensitive:false})).matches).toHaveLength(1);
    expect((await searchWorkspace(f.kernel,{path:"/workspace/a",query:"abc.*ed",caseSensitive:false,isRegex:true})).matches).toHaveLength(1);
    await expect(searchWorkspace(f.kernel,{path:"/workspace/a",query:"[",isRegex:true})).rejects.toThrow();
  });
  it("bounds regex work off the event loop", async () => {
    const f = fixture({"/workspace/a":"a".repeat(300) + "!\n"});
    const out = await searchWorkspace(f.kernel,{path:"/workspace/a",query:"^(a+)+$",isRegex:true});
    expect(out).toMatchObject({matches:[],partial:true,reasons:["regex_timeout"]});
  });
  it("propagates cancellation instead of turning it into partial results", async () => {
    const ctrl = new AbortController();
    const f = fixture({"/workspace/a":"text"});
    const pending = searchWorkspace(f.kernel,{path:"/workspace/a",query:"text",isRegex:true},{signal:ctrl.signal});
    ctrl.abort(new Error("stopped"));
    await expect(pending).rejects.toThrow("stopped");
  });
  it("keeps line numbers after an oversize line", async () => {
    const f = fixture({"/workspace/a":["x".repeat(24000),...Array(6).fill("x".repeat(24000)), "\nneedle"]});
    const out = await searchWorkspace(f.kernel,{path:"/workspace/a",query:"needle"});
    expect(out).toMatchObject({partial:true,reasons:["line_too_long"],matches:[{line:2,text:"needle"}]});
  });
  it("ignores only the file-leading BOM, handles split CRLF, and keeps a literal terminal CR",async()=>{
    const path="/workspace/a";
    const f=fixture({[path]:["\uFEFFneedle\r", "\nend\r"]});
    const first=await searchWorkspace(f.kernel,{path,query:"^needle$",isRegex:true});
    expect(first.matches).toEqual([{path,line:1,text:"needle"}]);
    const last=await searchWorkspace(f.kernel,{path,query:"end"});
    expect(last.matches).toEqual([{path,line:2,text:"end\r"}]);
  });
  it("stops after the first hit per file, preserving path-only output and exact limits",async()=>{
    const f=fixture({"/workspace/a":["first needle\n","unread tail needle\n"],"/workspace/b":["prefix\n","needle\n","second unread tail"]},
      {"/workspace":[[file("a"),file("b")]]});
    const out=await searchWorkspace(f.kernel,{query:"needle",mode:"files",maxMatches:2,isRegex:true});
    expect(out).toMatchObject({matches:[{path:"/workspace/a"},{path:"/workspace/b"}],mode:"files",partial:false});
    expect(f.calls.filter(c=>c.action==="read").map(c=>[c.path,c.cursor])).toEqual([
      ["/workspace/a",undefined],["/workspace/b",undefined],["/workspace/b","1"],
    ]);
    expect((await searchWorkspace(f.kernel,{query:"needle",mode:"files",maxMatches:1})).reasons).toEqual(["match_limit"]);
  });

  it("completes non-matching files and can prove a hit across a text page boundary",async()=>{
    const f=fixture({"/workspace/a":["prefix NEED","LE\n","never read"],"/workspace/b":["nothing\n","nothing"]},
      {"/workspace":[[file("a"),file("b")]]});
    const out=await searchWorkspace(f.kernel,{query:"NEEDLE",mode:"files"});
    expect(out).toMatchObject({matches:[{path:"/workspace/a"}],partial:false});
    expect(f.calls.filter(c=>c.action==="read")).toHaveLength(4);
  });
  it("shares anchored glob semantics, skipping unrelated directories and files before opening them", async () => {
    const f = fixture({"/workspace/src/real.ts":"needle", "/workspace/src/deep/nested.ts":"needle", "/workspace/noise.ts":"needle"},{
      "/workspace":[[file("noise.ts"),{name:"src",kind:"dir"},{name:"other",kind:"dir"}]],
      "/workspace/src":[[file("real.ts"),file("doc.md"),{name:"deep",kind:"dir"}]],
      "/workspace/src/deep":[[file("nested.ts")]],
    });
    const out = await searchWorkspace(f.kernel,{query:"needle",glob:"src/**/*.ts",mode:"files"});
    expect(out).toMatchObject({partial:false,scannedFiles:2,matches:[{path:"/workspace/src/real.ts"},{path:"/workspace/src/deep/nested.ts"}]});
    expect(f.calls.map(c=>c.path)).toEqual([
      "/workspace","/workspace/src","/workspace/src/real.ts","/workspace/src/deep","/workspace/src/deep/nested.ts",
    ]);
    await expect(searchWorkspace(f.kernel,{query:"needle",glob:"../*.ts"})).rejects.toThrow("root-relative");
  });

  it("does not open a non-matching direct file and does not mask a denied root",async () => {
    const f=fixture({"/workspace/a.md":"needle"});
    const out=await searchWorkspace(f.kernel,{path:"/workspace/a.md",glob:"*.ts",query:"needle"});
    expect(out).toMatchObject({matches:[],partial:false,scannedFiles:0});
    expect(f.calls.map(c=>c.action)).toEqual(["readdir"]);
    const denied={async invoke() {throw new Error("capability denied");}} as unknown as Parameters<typeof searchWorkspace>[0];
    await expect(searchWorkspace(denied,{path:"/denied/a.md",glob:"*.ts",query:"needle"})).rejects.toThrow("capability denied");
  });
});
