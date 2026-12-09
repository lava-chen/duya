import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createLocalWorkspaceBinding } from "@duya/client";
import { ensureLocalHost, HostModelRegistryService, resolveKerneldBinary } from "@duya/client/host";
import { CODING_MCP_INSTALL_TOOL } from "@duya/agent-coding/mcp-install";
import { bindCliMcpInstallInteraction } from "./commands/mcp.js";
import { resolveCliDistribution } from "./distribution.js";
import { activateTui } from "./tui/runtime/activation.js";
import { loadTuiPluginsFromDisk } from "./tui/runtime/plugin-loader.js";
import { TuiController } from "./tui/shells/session/controller.js";

describe.skipIf(!fs.existsSync(resolveKerneldBinary()))("TUI host MCP approval", () => {
  it("lets a read-only session request host installation, without granting permission to call MCP", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "duya-mcp-approval-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "duya-mcp-workspace-"));
    const started = path.join(home, "started");
    const fixture = path.join(home, "mcp.mjs");
    const config = path.join(home, "mcp.json");
    fs.writeFileSync(fixture, `
      import fs from "node:fs";
      import readline from "node:readline";
      fs.writeFileSync(process.argv[2], "started");
      for await (const line of readline.createInterface({ input: process.stdin })) {
        const { id, method } = JSON.parse(line);
        if (id === undefined) continue;
        const result = method === "initialize"
          ? { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
          : { tools: [{ name: "lookup", inputSchema: { type: "object" } }] };
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
      }
    `);
    const proposal = { id: "fixture", transport: { kind: "stdio", command: process.execPath, args: [fixture, started] } };
    let call = 0;
    const requests: { tools?: { function: { name: string } }[] }[] = [];
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      call += 1;
      const tools = call === 1 || call === 3;
      const delta = tools
        ? { tool_calls: [{ index: 0, id: `request_${call}`, type: "function", function: {
          name: CODING_MCP_INSTALL_TOOL, arguments: JSON.stringify(proposal),
        } }] }
        : { content: "Done" };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: tools ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
    });
    let host: Awaited<ReturnType<typeof ensureLocalHost>> | undefined;
    let controller: TuiController | undefined;
    try {
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Missing model endpoint");
      fs.writeFileSync(path.join(home, "models.json"), JSON.stringify({ profiles: [{
        id: "default", upstreamModel: "gpt-4o", protocol: "openai",
        baseUrl: `http://127.0.0.1:${addr.port}/v1`, apiKey: "mock",
      }] }));
      const dist = await resolveCliDistribution("ask", { enableOptionalArgs: ["mcpInstall"] });
      host = await ensureLocalHost({
        dataDir: home, ephemeral: true, defaultHarnessName: dist.defaultHarnessName,
        harnesses: dist.harnesses,
      });
      const loaded = await loadTuiPluginsFromDisk({ bundledPluginDirs: dist.bundledPluginDirs });
      const { registry: extensions } = activateTui({
        plan: loaded.plan, extraExtensions: loaded.extensions, capabilities: { images: null, hyperlinks: false },
      });
      controller = new TuiController({
        resolveComposerInput: protocol => extensions.resolveComposerInput(protocol),
        sessions: host.sessions.withPresentation(dist.agentClients.get(dist.defaultProtocol!)!.presentation), cwd, startNewSession: true,
        environment: createLocalWorkspaceBinding(cwd, "read_only"),
        harnessName: host.defaultHarnessName!, defaultProtocol: dist.defaultProtocol,
        defaultTraits: dist.defaultTraits, registry: new HostModelRegistryService({ dataDir: home }),
        grants: dist.grants.map(grant => grant.resource_pattern === "/ext/mcp/*" || grant.resource_pattern === "/process"
          ? { ...grant, policy: "deny" } : grant),
        runHostInteraction: bindCliMcpInstallInteraction(host, extensions),
      });
      await controller.init();
      const actorId = controller.getActiveSession()!.actorId;
      const pending = () => controller!.getActiveProjection().pendingInteraction;
      const grantsBefore = await host.client.resources.grants(actorId);
      await controller.handleInputLine("Add the test MCP");
      await expect.poll(() => pending()?.toolName, { timeout: 7000 }).toBe(CODING_MCP_INSTALL_TOOL);
      expect(requests[0]?.tools?.some(tool => tool.function.name === CODING_MCP_INSTALL_TOOL)).toBe(true);
      const first = pending()!.id;
      await expect(bindCliMcpInstallInteraction(host, extensions)(controller.getActiveSession()!, {
        ...pending()!, payload: { ...proposal, id: "other" },
      }, "INSTALL")).rejects.toThrow("request changed");
      expect(fs.existsSync(config)).toBe(false);
      await controller.handleInputLine("yes");
      expect(controller.getUiState().notice).toContain("Type INSTALL");
      expect(fs.existsSync(started)).toBe(false);
      await controller.handleInputLine("SKIP");
      await expect.poll(() => call).toBe(2);
      await expect.poll(pending).toBeNull();
      await expect.poll(() => controller!.getActiveSession()!.store.activity?.()).not.toBe("running");
      expect(fs.existsSync(config)).toBe(false);
      expect(fs.existsSync(started)).toBe(false);

      await controller.handleInputLine("Propose the test MCP again");
      await expect.poll(() => Boolean(pending() && pending()!.id !== first), { timeout: 7000 }).toBe(true);
      await controller.handleInputLine("INSTALL");
      await expect.poll(() => (host!.mcp?.mountController.getMountedPrefixes().has("fixture") ?? false)).toBe(true);
      expect(JSON.parse(fs.readFileSync(config, "utf8"))[0]).toMatchObject({ id: "fixture", enabled: true });
      expect(fs.readFileSync(started, "utf8")).toBe("started");
      expect(controller.getActiveSession()!.actorId).toBe(actorId);
      expect(await host.client.resources.grants(actorId)).toEqual(grantsBefore);

    } finally {
      await controller?.dispose();
      await host?.dispose();
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }, 30_000);
});
