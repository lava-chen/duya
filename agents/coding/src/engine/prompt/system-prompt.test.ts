import { describe, expect, it } from "vitest";
import type { VirtualFsClient } from "@duya-ai/harness-sdk";
import { loadProjectRuleSnapshots } from "./project-rules.js";
import {
  renderCodingSystemPrompt,
  renderCodingSystemPromptLayers,
} from "./system-prompt.js";
import type { CodingPromptEnvironment } from "./types.js";

const ENV: CodingPromptEnvironment = {
  surface: "cli",
  workspaceRoot: "/workspace",
  shell: "bash",
  platform: "linux",
};

describe("renderCodingSystemPrompt", () => {
  it("renders deterministically and stays byte-identical across cwd/env changes", () => {
    const a = renderCodingSystemPrompt(ENV);
    const b = renderCodingSystemPrompt({
      surface: "cli",
      workspaceRoot: "/other/repo",
      shell: "zsh",
      platform: "darwin",
      gitBranch: "feat/cache",
    });
    expect(a).toBe(b);
  });

  it("renders L1 opening and all four static sections in order without runtime metadata", () => {
    const text = renderCodingSystemPrompt(ENV);
    expect(text.startsWith("You are Duya, a coding agent.")).toBe(true);
    expect(text).toContain("Running in the CLI.");
    expect(text).toContain("Proceed with requested, reversible local work.");
    const workflowIdx = text.indexOf("<workflow>");
    const toolsIdx = text.indexOf("<tools>");
    const commIdx = text.indexOf("<communication>");
    const harnessIdx = text.indexOf("<harness>");
    expect(workflowIdx).toBeGreaterThan(0);
    expect(toolsIdx).toBeGreaterThan(workflowIdx);
    expect(commIdx).toBeGreaterThan(toolsIdx);
    expect(harnessIdx).toBeGreaterThan(commIdx);
    expect(text).not.toContain("<environment>");
    expect(text).not.toContain("<runtime_context>");
    expect(text).not.toContain("/workspace");
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  it("includes short static shell job guidance without research-specific rules", () => {
    const text = renderCodingSystemPrompt(ENV);
    expect(text).toContain("use that ID and the log cursor with `bash_status`");
    expect(text).toContain("Use `bash_wait` only when your next step depends");
    expect(text).toContain("check for existing side effects before considering a retry");
    expect(text).not.toContain("metrics.jsonl");
  });

  it("guides scoped Grep and a file shortlist before exact Read", () => {
    const text = renderCodingSystemPrompt(ENV);
    expect(text).toContain("Use `grep` with a narrow path or glob for text");
    expect(text).toContain('shortlist with `mode: "files"` before reading');
    expect(text).toContain("use `glob` to locate likely files rather than guessing a subtree");
    expect(text).toContain("instead of repeating the same scan");
  });

  it("suggests ripgrep only for broad searches with existing shell access", () => {
    const text = renderCodingSystemPrompt(ENV);
    expect(text).toContain("For broad workspace searches, prefer `rg` for text or `rg --files` for paths");
    expect(text).toContain("if installed and shell access is already granted for that scope");
    expect(text).toContain("otherwise use the read-only search tools without requesting extra permissions");
  });

  it("separates manual edits, full writes, and mechanical scripts", () => {
    const text=renderCodingSystemPrompt(ENV);
    expect(text).toContain("Use Edit for precise local changes and Write to create files or intentionally replace them with a Read version");
    expect(text).toContain("Never use Shell to bypass a version conflict, permission denial, or Edit size limit.");
  });

  it("emits zero L2 sections when capabilities are disabled or unconfigured", () => {
    const text = renderCodingSystemPrompt(ENV, {
      capabilities: {
        skills: [],
        mcp: { enabled: false },
        memory: { enabled: false, memoryDir: "/tmp/mem" },
        subagents: { enabled: true, toolName: "   " },
        selfDocs: { enabled: false, docsDir: "/docs" },
        surfaceMode: { hidesIntermediateOutput: false },
      },
    });
    for (const tag of [
      "<skills>",
      "<mcp>",
      "<memory>",
      "<subagents>",
      "<self_docs>",
      "<surface_mode>",
    ]) {
      expect(text).not.toContain(tag);
    }
  });

  it("renders L2 capabilities in fixed order and sorts skills stably by name", () => {
    const text = renderCodingSystemPrompt(ENV, {
      capabilities: {
        skills: [
          { name: "zeta", description: "Last skill", location: "/skills/zeta/SKILL.md" },
          { name: "alpha", description: "First skill", location: "/skills/alpha/SKILL.md" },
        ],
        mcp: { enabled: true, toolSearch: true },
        memory: { memoryDir: "/home/user/.duya/memory" },
        subagents: { toolName: "subagent" },
        selfDocs: { docsDir: "/usr/share/duya/docs" },
        surfaceMode: { hidesIntermediateOutput: true },
      },
    });

    const positions = [
      text.indexOf("<harness>"),
      text.indexOf("<skills>"),
      text.indexOf("<mcp>"),
      text.indexOf("<memory>"),
      text.indexOf("<subagents>"),
      text.indexOf("<self_docs>"),
      text.indexOf("<surface_mode>"),
    ];
    for (let i = 1; i < positions.length; i++) {
      expect(positions[i]).toBeGreaterThan(positions[i - 1]!);
    }

    const alphaLine = "- alpha: First skill (/skills/alpha/SKILL.md)";
    const zetaLine = "- zeta: Last skill (/skills/zeta/SKILL.md)";
    expect(text.indexOf(alphaLine)).toBeLessThan(text.indexOf(zetaLine));
    expect(text).toContain("Use `tool_search` to discover authorized namespaces and tools");
    expect(text).toContain("Use `subagent` to isolate high-noise codebase exploration");
    expect(text).toContain("Persistent memory is stored at `/home/user/.duya/memory`");
    expect(text).toContain("Duya documentation lives at `/usr/share/duya/docs`");
    expect(text).toContain("The user only sees your final message");
  });

  it("omits deferred tool_search paragraph when mcp.toolSearch is false", () => {
    const text = renderCodingSystemPrompt(ENV, {
      capabilities: {
        mcp: { enabled: true, toolSearch: false },
      },
    });
    expect(text).toContain("<mcp>");
    expect(text).not.toContain("tool_search");
  });

  it("points installation to host approval only when the surface supports it", () => {
    const approved = renderCodingSystemPrompt(ENV, {
      capabilities: { mcp: { enabled: true, installApproval: true } },
    });
    expect(approved).toContain("use `request_mcp_install` to open the host approval prompt");
    expect(approved).toContain("without changing session sandbox or tool permissions");
    const unsupported = renderCodingSystemPrompt(ENV, { capabilities: { mcp: { enabled: true } } });
    expect(unsupported).not.toContain("request_mcp_install");
    expect(unsupported).toContain("This surface cannot approve MCP installation.");
  });

  it("renders the identity for the launching surface", () => {
    const text = renderCodingSystemPrompt({ ...ENV, surface: "desktop" });
    expect(text).toContain("Running in the desktop app.");
    expect(text).not.toContain("CLI");
  });

  it("separates L1+L2 staticPrefix from L3 projectRules and places extraSections in staticPrefix", () => {
    const layers = renderCodingSystemPromptLayers(ENV, {
      extraSections: ["<alpha>\nA\n</alpha>", "   "],
      projectRules: [{ path: "/workspace/AGENTS.md", content: "Follow strict TS." }],
    });
    expect(layers.globalPrefix).not.toContain("<alpha>\nA\n</alpha>");
    expect(layers.sessionPrefix).toContain("<alpha>\nA\n</alpha>");
    expect(layers.sessionPrefix).toContain("Running in the CLI.");
    expect(layers.staticPrefix).toContain("<alpha>\nA\n</alpha>");
    expect(layers.staticPrefix).not.toContain("<project_instructions");
    expect(layers.projectRules).toContain(
      '<project_instructions path="/workspace/AGENTS.md">\nFollow strict TS.\n</project_instructions>',
    );

    const combined = renderCodingSystemPrompt(ENV, {
      extraSections: ["<alpha>\nA\n</alpha>"],
      projectRules: [{ path: "/workspace/AGENTS.md", content: "Follow strict TS." }],
    });
    expect(combined.indexOf("<alpha>")).toBeLessThan(combined.indexOf("<project_instructions"));
  });

  it("keeps the global prefix byte-identical across surfaces, workspaces and capability paths", () => {
    const cli = renderCodingSystemPromptLayers(ENV, {
      capabilities: {
        skills: [{ name: "alpha", description: "First skill", location: "/skills/alpha/SKILL.md" }],
        memory: { memoryDir: "/home/user/.duya/memory" },
        selfDocs: { docsDir: "/usr/share/duya/docs" },
      },
    });
    const desktop = renderCodingSystemPromptLayers(
      { surface: "desktop", workspaceRoot: "/other/repo", shell: "zsh", platform: "darwin" },
      {
        capabilities: {
          skills: [{ name: "beta", description: "Other skill", location: "/elsewhere/beta/SKILL.md" }],
          memory: { memoryDir: "/tmp/other-memory" },
          selfDocs: { docsDir: "/other/docs" },
        },
      },
    );
    expect(desktop.globalPrefix).toBe(cli.globalPrefix);
    expect(desktop.globalPrefix).not.toContain("CLI");
    expect(desktop.globalPrefix).not.toContain("desktop");
    expect(desktop.globalPrefix).not.toContain("/skills/");
    expect(desktop.globalPrefix).not.toContain(".duya/memory");
    expect(desktop.sessionPrefix).not.toBe(cli.sessionPrefix);
    expect(desktop.sessionPrefix).toContain("Running in the desktop app.");
    expect(desktop.sessionPrefix).toContain("/elsewhere/beta/SKILL.md");
    expect(cli.sessionPrefix).toContain("Running in the CLI.");
    // The combined static prefix is still the concatenation of the two layers.
    expect(cli.staticPrefix).toBe(`${cli.globalPrefix}\n\n${cli.sessionPrefix}`);
  });

  it("loads project rule snapshots while ignoring missing files", async () => {
    const files: Record<string, string> = {
      "/workspace/AGENTS.md": "  Keep changes minimal.  ",
    };
    const fs = {
      async readText(p: string) {
        if (!(p in files)) throw new Error("ENOENT");
        return files[p]!;
      },
    } as unknown as VirtualFsClient;

    const snapshots = await loadProjectRuleSnapshots(fs);
    expect(snapshots).toEqual([
      { path: "/workspace/AGENTS.md", content: "Keep changes minimal." },
    ]);
  });
});
