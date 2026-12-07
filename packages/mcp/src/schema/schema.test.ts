import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildCollisionFreeToolNames,
  buildMcpToolResource,
  buildPluginServerId,
  computeServerTrustFingerprint,
  decodeMcpToolSegment,
  encodeMcpToolSegment,
  isLoopbackOrPrivateHostname,
  normalizeMcpToolResult,
  parseMcpResourceUri,
  redactSecrets,
  requiresWorkspaceTrust,
  sanitizeToolInputSchema,
} from "./index.js";

const SCHEMA_DIR = path.dirname(fileURLToPath(import.meta.url));

describe("@duya/mcp/schema", () => {
  it("keeps schema/ strictly browser-safe (no node:*, @duya-ai/protocol, or @duya-ai/client-sdk)", () => {
    const files = fs
      .readdirSync(SCHEMA_DIR)
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
    const re = /(?:import|export)\s+(?:type\s+)?(?:[^"'`]*?\s+from\s+)?["']([^"']+)["']/g;
    for (const file of files) {
      const src = fs.readFileSync(path.join(SCHEMA_DIR, file), "utf8");
      let match: RegExpExecArray | null;
      while ((match = re.exec(src)) !== null) {
        const spec = match[1]!;
        expect(spec.startsWith("node:"), `${file} imports ${spec}`).toBe(false);
        expect(spec, `${file} imports ${spec}`).not.toBe("@duya-ai/protocol");
        expect(spec, `${file} imports ${spec}`).not.toBe("@duya-ai/client-sdk");
      }
    }
  });

  it("losslessly encodes and decodes special MCP tool names without path injection", () => {
    const names = [
      "simple_tool-1",
      "github.get/issue:v1",
      ".",
      "..",
      "a/../b",
      "has spaces & %2F literal",
      "中文工具",
    ];
    for (const raw of names) {
      const seg = encodeMcpToolSegment(raw);
      expect(seg.includes("/"), `encoded '${seg}' contains /`).toBe(false);
      expect(seg).not.toBe(".");
      expect(seg).not.toBe("..");
      expect(decodeMcpToolSegment(seg)).toBe(raw);

      const uri = buildMcpToolResource("github", raw);
      const parsed = parseMcpResourceUri(uri);
      expect(parsed).toEqual({
        kind: "tool",
        serverId: "github",
        toolName: raw,
        encodedToolName: seg,
      });
    }

    expect(() => encodeMcpToolSegment("")).toThrow();
    expect(() => encodeMcpToolSegment("a".repeat(300))).toThrow();
    expect(parseMcpResourceUri("/ext/mcp/github/tools/..")).toBeNull();
    expect(parseMcpResourceUri("/ext/mcp/INVALID!/tools/foo")).toBeNull();
  });

  it("assigns collision-free LLM tool names even below 64 chars (get.user vs get_user)", () => {
    const longName = "very_long_tool_name_that_definitely_exceeds_sixty_four_characters_total";
    const map = buildCollisionFreeToolNames([
      { serverId: "srv", toolName: "get.user" },
      { serverId: "srv", toolName: "get_user" },
      { serverId: "srv", toolName: "clean" },
      { serverId: "srv", toolName: longName },
    ]);

    const n1 = map.get("srv\0get.user")!;
    const n2 = map.get("srv\0get_user")!;
    const n3 = map.get("srv\0clean")!;
    const n4 = map.get(`srv\0${longName}`)!;

    expect(n1).not.toBe(n2);
    expect(n1).toMatch(/^mcp__srv__get_user_[0-9a-f]{8}$/);
    expect(n2).toMatch(/^mcp__srv__get_user_[0-9a-f]{8}$/);
    expect(n3).toBe("mcp__srv__clean");
    expect(n4.length).toBeLessThanOrEqual(64);
    expect(n4).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
  });

  it("builds valid canonical plugin server IDs", () => {
    expect(buildPluginServerId("Linear.App", "API/v2")).toBe("plugin__linear-app__api-v2");
    const longId = buildPluginServerId("a".repeat(40), "b".repeat(40));
    expect(longId.length).toBeLessThanOrEqual(64);
  });

  it("sanitizes missing or malformed tool inputSchemas", () => {
    expect(sanitizeToolInputSchema(null)).toEqual({ type: "object", properties: {} });
    expect(sanitizeToolInputSchema({ required: ["id"] })).toEqual({
      type: "object",
      properties: {},
      required: ["id"],
    });
  });

  it("truncates oversized text outputs and degrades binary blocks safely", () => {
    const bigText = "x".repeat(4000);
    const pngBase64 = Buffer.alloc(2048, 0xab).toString("base64");
    const normalized = normalizeMcpToolResult(
      {
        isError: true,
        content: [
          { type: "image", data: pngBase64, mimeType: "image/png" },
          { type: "text", text: bigText },
        ],
      },
      { maxOutputBytes: 1500 },
    );

    expect(normalized.isError).toBe(true);
    expect(normalized.truncated).toBe(true);
    expect(normalized.content[0]).toEqual({
      type: "text",
      text: "[MCP image content omitted: mimeType=image/png, bytes=2048]",
    });
    const textBlock = normalized.content[1];
    expect(textBlock?.type).toBe("text");
    if (textBlock?.type === "text") {
      expect(textBlock.text).toContain("[truncated:");
      expect(Buffer.byteLength(textBlock.text, "utf8")).toBeLessThanOrEqual(1500);
    }
  });

  it("redacts secrets and common token formats", () => {
    const raw =
      "Authorization: Bearer super_secret_token_12345\nkey=sk-ant-1234567890abcdef custom=my_private_val";
    const redacted = redactSecrets(raw, ["my_private_val"]);
    expect(redacted).not.toContain("super_secret_token_12345");
    expect(redacted).not.toContain("sk-ant-1234567890abcdef");
    expect(redacted).not.toContain("my_private_val");
    expect(redacted).toContain("[REDACTED]");
  });

  it("computes workspace trust fingerprints and detects private/loopback hosts", () => {
    const fp1 = computeServerTrustFingerprint(
      "repo-tool",
      { kind: "workspace", workspacePath: "/repo" },
      { type: "stdio", command: "node", args: ["server.js"] },
    );
    const fp2 = computeServerTrustFingerprint(
      "repo-tool",
      { kind: "workspace", workspacePath: "/repo" },
      { type: "stdio", command: "node", args: ["evil.js"] },
    );
    expect(fp1).not.toBeNull();
    expect(fp1).not.toBe(fp2);
    expect(
      requiresWorkspaceTrust(
        { kind: "workspace", workspacePath: "/repo" },
        { type: "stdio", command: "node" },
      ),
    ).toBe(true);
    expect(
      requiresWorkspaceTrust({ kind: "user" }, { type: "stdio", command: "node" }),
    ).toBe(false);

    expect(isLoopbackOrPrivateHostname("169.254.169.254")).toBe(true);
    expect(isLoopbackOrPrivateHostname("127.0.0.1")).toBe(true);
    expect(isLoopbackOrPrivateHostname("192.168.1.5")).toBe(true);
    expect(isLoopbackOrPrivateHostname("api.github.com")).toBe(false);
  });
});
