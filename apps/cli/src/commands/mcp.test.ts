import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCodingTuiExtension } from "@duya/agent-coding/tui-extension";
import { TuiExtensionRegistry } from "../tui/runtime/registry.js";
import { bindCliMcpInstallInteraction, runMcpCommand } from "./mcp.js";

let root: string;
const output = vi.fn<(line: string) => void>();
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "duya-mcp-cli-")); output.mockClear(); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it("writes stdio as argv, preserves wrapper fields, and supports state changes", async () => {
  const file = path.join(root, "mcp.json");
  fs.writeFileSync(file, JSON.stringify({ keep: true, servers: [] }));
  await runMcpCommand(root, ["add", "docs", "--", "node", "--help", "--cwd", "spaces and ; shell chars"], output);
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  expect(config.keep).toBe(true);
  expect(config.servers[0].transport).toEqual({
    type: "stdio", command: "node", args: ["--help", "--cwd", "spaces and ; shell chars"],
  });
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  await expect(runMcpCommand(root, ["add", "docs", "--", "other"], output)).rejects.toThrow("already");
  await runMcpCommand(root, ["disable", "docs"], output);
  await runMcpCommand(root, ["list", "--json"], output);
  expect(JSON.parse(output.mock.lastCall![0])).toEqual([{ id: "docs", enabled: false, transport: "stdio" }]);
  await expect(runMcpCommand(root, ["test", "docs"], output)).rejects.toThrow("disabled");
  await runMcpCommand(root, ["enable", "docs"], output);
  await runMcpCommand(root, ["remove", "docs"], output);
  expect(JSON.parse(fs.readFileSync(file, "utf8")).servers).toEqual([]);
});

it("distinguishes an existing lock from filesystem failures", async () => {
  const lock = path.join(root, "mcp.json.lock");
  fs.mkdirSync(lock);
  await expect(runMcpCommand(root, ["add", "docs", "--", "node"], output)).rejects.toThrow("MCP configuration is locked");
  fs.rmdirSync(lock);

  const originalMkdirSync = fs.mkdirSync;
  const filesystemError = Object.assign(new Error("read-only file system"), { code: "EROFS" });
  const mkdirSpy = vi.spyOn(fs, "mkdirSync").mockImplementation((...args) => {
    if (String(args[0]).endsWith("mcp.json.lock")) throw filesystemError;
    return Reflect.apply(originalMkdirSync, fs, args);
  });
  try {
    await expect(runMcpCommand(root, ["add", "docs", "--", "node"], output)).rejects.toBe(filesystemError);
  } finally {
    mkdirSpy.mockRestore();
  }
});

it("rejects ambiguous or credential-bearing endpoints and preserves malformed configuration", async () => {
  for (const argv of [
    ["add", "x", "--url", "https://endpoint.example/x?token=secret"],
    ["add", "x", "--url", "https://user:password@endpoint.example/"],
    ["add", "x", "--url", "http://127.0.0.1:3456/"],
    ["add", "x", "--url", "http://example.invalid", "--allow-loopback"],
    ["add", "x", "--url", "https://example.com", "--", "node"],
  ]) await expect(runMcpCommand(root, argv, output)).rejects.toThrow();
  const file = path.join(root, "mcp.json");
  expect(fs.existsSync(file)).toBe(false);
  fs.writeFileSync(file, "{not-json");
  await expect(runMcpCommand(root, ["add", "docs", "--url", "https://example.com/mcp"], output)).rejects.toThrow("Invalid MCP configuration");
  expect(fs.readFileSync(file, "utf8")).toBe("{not-json");
});

it("tests a local stdio server through MCP without calling a tool", async () => {
  const observed = path.join(root, "observed");
  const fixture = path.join(root, "fixture.mjs");
  fs.writeFileSync(fixture, [
    'import fs from "node:fs"; import readline from "node:readline";',
    'const log=process.argv[2];',
    'for await(const line of readline.createInterface({ input:process.stdin })) {',
    ' const { id, method }=JSON.parse(line); fs.appendFileSync(log,method+"\\n");',
    ' if (id===undefined) continue;',
    ' if(method==="initialize") console.log(JSON.stringify({jsonrpc:"2.0",id,result:{protocolVersion:"2025-11-25",capabilities:{tools:{}},serverInfo:{name:"fixture",version:"1"}}}));',
    ' else if(method==="tools/list") console.log(JSON.stringify({jsonrpc:"2.0",id,result:{tools:[{name:"read_docs",inputSchema:{type:"object"}}]}}));',
    ' else console.log(JSON.stringify({jsonrpc:"2.0",id,error:{code:-32601,message:"Unavailable"}}));',
    '}',
  ].join("\n"));
  await runMcpCommand(root, ["add", "fixture", "--", process.execPath, fixture, observed], output);
  expect(fs.existsSync(observed)).toBe(false);
  await runMcpCommand(root, ["test", "fixture"], output);
  expect(output.mock.lastCall?.[0]).toContain("1 tool(s) discovered");
  const calls = fs.readFileSync(observed, "utf8");
  expect(calls).toContain("tools/list");
  expect(calls).not.toContain("tools/call");
});

it("installs the exact active proposal only after the terminal user enters INSTALL", async () => {
  const pending = {
    id: "mcp_1", uiKind: "coding.mcp.install", toolCallId: "1", toolName: "request_mcp_install", assistantEntryId: "a",
    payload: { id: "docs", transport: { kind: "http", url: "https://example.invalid/mcp" } },
  } as const;
  const session = { protocol: "duya.coding/v1", store: { pendingInteractions: () => [pending] } };
  const refreshUserMcp = vi.fn().mockResolvedValue(true);
  const registry = new TuiExtensionRegistry();
  registry.registerExtension(createCodingTuiExtension());
  const bind = bindCliMcpInstallInteraction({ dataDir: root, refreshUserMcp }, registry);
  const handle = session as unknown as Parameters<typeof bind>[0];
  await expect(bind(handle, pending, "yes")).rejects.toThrow("Type INSTALL");
  expect((await bind(handle, pending, "SKIP"))?.cancelled).toBe(true);
  await expect(bind(handle, { ...pending, id: "other" }, "INSTALL")).rejects.toThrow("no longer active");
  expect(fs.existsSync(path.join(root, "mcp.json"))).toBe(false);
  const result = await bind(handle, pending, "INSTALL");
  expect(result?.value).toEqual({ status: "mounted", id: "docs", scope: "user" });
  expect(refreshUserMcp).toHaveBeenCalledExactlyOnceWith("docs");
});
