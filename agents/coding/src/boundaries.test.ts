import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CODING_PROTOCOL_ID, CODING_TRAITS } from "./protocol.js";
import { codingAgentManifest, DEFAULT_CODING_HARNESS_NAME } from "./registration.js";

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
    for (const entry of ["index.ts", "cli.ts", "loop/actor.ts", "loop/scheduler.ts"]) {
      const filename = `harness/${entry}`;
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

  it("describes the Agent executable, protocol and requirements in its install manifest", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(PKG_DIR, "package.json"), "utf8"));
    expect(codingAgentManifest.name).toBe("coding");
    expect(codingAgentManifest.version).toBe(pkg.version);
    expect(codingAgentManifest.entrypoint.program).toBe("node");
    expect(codingAgentManifest.entrypoint.args).toEqual([pkg.bin["duya-agent-coding"]]);
    expect(DEFAULT_CODING_HARNESS_NAME).toBe("duya-coding");
    expect(codingAgentManifest.protocol.id).toBe(CODING_PROTOCOL_ID);
    expect(codingAgentManifest.protocol.traits).toEqual([...CODING_TRAITS]);
    expect(codingAgentManifest.requires?.models).toEqual(["default"]);
    expect(codingAgentManifest.requires?.resources?.map((r) => r.resource)).toEqual(["/fs", "/process"]);
    expect(pkg.exports["./agent.json"]).toBe("./agent.json");
    expect(fs.existsSync(path.join(PKG_DIR, "duya-plugin.json"))).toBe(false);
    expect(pkg.exports["./tui-extension"].import).toBe("./dist/tui/index.js");
    expect(pkg.dependencies["@duya/tui-sdk"]).toBeUndefined();
    expect(pkg.peerDependenciesMeta["@duya/tui-sdk"].optional).toBe(true);
  });

  it("keeps the Coding TUI dependencies in the TUI entry", () => {
    const tuiSource = fs.readFileSync(path.join(SRC_DIR, "tui", "index.ts"), "utf8");
    expect(extractImportSpecifiers(tuiSource)).toEqual([
      "@duya/harness/protocol",
      "@duya/protocol",
      "@duya/tui-sdk",
      "../protocol.js",
    ]);
    for (const entry of fs.readdirSync(path.join(SRC_DIR, "harness"), { recursive: true })) {
      if (!entry.endsWith(".ts") || entry.endsWith(".test.ts")) continue;
      const source = fs.readFileSync(path.join(SRC_DIR, "harness", entry), "utf8");
      expect(source).not.toMatch(/["'][^"']*(?:@duya\/tui-sdk|\/tui\/)/);
    }
  });
});
