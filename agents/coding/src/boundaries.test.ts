import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentManifest } from "@duya/harness/protocol";
import { describe, expect, it } from "vitest";
import { CODING_PROTOCOL_ID, CODING_TRAITS } from "./protocol.js";

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_DIR = path.resolve(SRC_DIR, "..");

function extractImportSpecifiers(source: string): string[] {
  const specs: string[] = [];
  const re = /(?:import|export)\s+(?:type\s+)?(?:[^"'`]*?\s+from\s+)?["']([^"']+)["']/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    if (match[1]) specs.push(match[1]);
  }
  return specs;
}

describe("@duya/agent-coding architecture boundaries", () => {
  it("keeps protocol.ts strictly browser-safe (only @duya/harness/protocol and traits/*)", () => {
    const file = path.join(SRC_DIR, "protocol.ts");
    const specs = extractImportSpecifiers(fs.readFileSync(file, "utf8"));
    for (const spec of specs) {
      expect(spec.startsWith("node:"), `protocol.ts imports ${spec}`).toBe(false);
      expect(
        spec === "@duya/harness/protocol" || spec.startsWith("@duya/harness/traits/"),
        `protocol.ts imports disallowed specifier: ${spec}`,
      ).toBe(true);
    }
  });

  it("consumes @duya/harness exclusively via public package exports and owns its own loop (no createReAct)", () => {
    for (const filename of ["index.ts", "duya-agent-coding.ts", "loop/actor.ts", "loop/scheduler.ts"]) {
      const file = path.join(SRC_DIR, filename);
      const specs = extractImportSpecifiers(fs.readFileSync(file, "utf8"));
      for (const spec of specs) {
        expect(spec, `${filename} bypasses harness SDK`).not.toBe("@duya/harness-sdk");
        expect(spec, `${filename} depends on black-box createReAct starter`).not.toBe(
          "@duya/harness/kits/react",
        );
        if (spec.startsWith("..")) {
          const resolved = path.resolve(path.dirname(file), spec);
          expect(resolved.startsWith(SRC_DIR), `${filename} escapes package via ${spec}`).toBe(true);
        }
      }
    }
  });

  it("validates agent.json against AgentManifest contract", () => {
    const raw = fs.readFileSync(path.join(PKG_DIR, "agent.json"), "utf8");
    const manifest = JSON.parse(raw) as AgentManifest;
    expect(manifest.name).toBe("coding");
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(manifest.entrypoint.program).toBe("node");
    expect(manifest.entrypoint.args).toEqual(["./dist/duya-agent-coding.js"]);
    expect(manifest.protocol.id).toBe(CODING_PROTOCOL_ID);
    expect(manifest.protocol.traits).toEqual([...CODING_TRAITS]);
    if (manifest.assets?.skillsDir) {
      expect(fs.existsSync(path.resolve(PKG_DIR, manifest.assets.skillsDir))).toBe(true);
    }
    expect(manifest.requires?.models).toContain("default");
    expect(manifest.requires?.resources?.some((r) => r.resource === "/fs")).toBe(true);
    expect(manifest.requires?.resources?.some((r) => r.resource === "/process")).toBe(true);
  });

  it("validates duya-plugin.json for bundled harness & TUI plugin discovery", () => {
    const raw = fs.readFileSync(path.join(PKG_DIR, "duya-plugin.json"), "utf8");
    const plugin = JSON.parse(raw) as {
      schemaVersion: number;
      id: string;
      version: string;
      contributes?: {
        harness?: { entry: string; harnessIds?: string[]; protocol?: string; traits?: string[]; trustTier?: string };
        tui?: { entry: string; trustTier?: string };
      };
    };
    expect(plugin.schemaVersion).toBe(1);
    expect(plugin.id).toBe("duya.agent-coding");
    expect(plugin.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(plugin.contributes?.harness?.entry).toBe("./dist/duya-agent-coding.js");
    expect(plugin.contributes?.harness?.harnessIds).toEqual(["duya-coding"]);
    expect(plugin.contributes?.harness?.protocol).toBe(CODING_PROTOCOL_ID);
    expect(plugin.contributes?.harness?.traits).toEqual([...CODING_TRAITS]);
    expect(plugin.contributes?.tui?.entry).toBe("./dist/tui-extension.js");
    expect(plugin.contributes?.tui?.trustTier).toBe("in-process-trusted");
  });
});
