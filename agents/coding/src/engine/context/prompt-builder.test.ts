import { describe, expect, it } from "vitest";
import type { RuntimeHandle } from "../shared.js";
import type { CodingControlState } from "../../protocol.js";
import { buildCodingModelRequest } from "./prompt-builder.js";

const rt = { state: {} } as unknown as RuntimeHandle<CodingControlState>;

describe("buildCodingModelRequest system layers", () => {
  it("sends global, session and project-rules layers as separate cacheable parts", async () => {
    const req = await buildCodingModelRequest({
      globalSystemPrompt: "You are Duya, a coding agent.",
      sessionSystemPrompt: "Running in the CLI.",
      projectRulesPrompt: "Follow strict TS.",
      rt,
      entries: [],
      tools: [{ name: "read", description: "read", inputSchema: { type: "object" } }],
      context: { pinnedPrefix: [] },
      deferHooks: true,
    });
    expect(req.system).toEqual([
      { text: "You are Duya, a coding agent.", cacheHint: "prefix_boundary" },
      { text: "Running in the CLI.", cacheHint: "prefix_boundary" },
      { text: "Follow strict TS.", cacheHint: "prefix_boundary" },
    ]);
    expect(req.messages).toEqual([]);
    expect(req.tools).toHaveLength(1);
  });

  it("joins extension pinned slots into the session layer, not the global one", async () => {
    const req = await buildCodingModelRequest({
      globalSystemPrompt: "You are Duya, a coding agent.",
      sessionSystemPrompt: "Running in the CLI.",
      rt,
      entries: [],
      tools: [],
      context: { pinnedPrefix: ["<pinned>\nP\n</pinned>"] },
      deferHooks: true,
    });
    expect(req.system).toHaveLength(2);
    expect(req.system![0]!.text).not.toContain("<pinned>");
    expect(req.system![1]!.text).toContain("Running in the CLI.\n\n<pinned>\nP\n</pinned>");
  });

  it("falls back to a single unsplit base prefix for callers without layers", async () => {
    const req = await buildCodingModelRequest({
      baseSystemPrompt: "System",
      rt,
      entries: [],
      tools: [],
      context: { pinnedPrefix: [] },
      deferHooks: true,
    });
    expect(req.system).toEqual([{ text: "System", cacheHint: "prefix_boundary" }]);
  });

  it("omits the system key when no layer is provided", async () => {
    const req = await buildCodingModelRequest({
      rt,
      entries: [],
      tools: [],
      context: { pinnedPrefix: [] },
      deferHooks: true,
    });
    expect(req.system).toBeUndefined();
  });
});
