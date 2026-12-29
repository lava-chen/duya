import { discoverPluginsInDir } from "@duya/plugin/node";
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
  it("keeps the private protocol browser-safe", () => {
    const file = path.join(SRC_DIR, "protocol.ts");
    // The wire vocabulary shares SDK types; only erased imports may cross this boundary.
    const source = fs.readFileSync(file, "utf8").replace(
      /^(?:import|export) type \{[^}]*\} from ["']@duya-ai\/protocol["'];?$/gm,
      "",
    );
    const specs = extractImportSpecifiers(source);
    for (const spec of specs) {
      expect(spec.startsWith("node:"), `protocol.ts imports ${spec}`).toBe(false);
      expect(
        spec.startsWith("./wire/") || spec === "./permissions/types.js",
        `protocol.ts imports disallowed specifier: ${spec}`,
      ).toBe(true);
    }
  });

  it("keeps Coding runtime on public Agent libraries and owns its own loop", () => {
    for (const entry of ["index.ts", "cli.ts", "loop/actor.ts", "loop/scheduler.ts"]) {
      const filename = `engine/${entry}`;
      const file = path.join(SRC_DIR, filename);
      const specs = extractImportSpecifiers(fs.readFileSync(file, "utf8"));
      for (const spec of specs) {
        expect(spec, "Coding runtime imports a Host capability").not.toMatch(/^@duya\/client(?:-sdk)?(?:\/|$)/);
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
    expect(codingAgentManifest.requires?.models).toEqual(["*"]);
    expect(codingAgentManifest.requires?.resources?.map((r) => r.resource)).toEqual(["/fs", "/process", "/ext/mcp/*"]);
    expect(codingAgentManifest.requires?.resources?.find(r => r.resource === "/ext/mcp/*")?.policy).toBe("allow"); // Session policy separately gates side effects.
    const { plugins, diagnostics } = discoverPluginsInDir(PKG_DIR, "bundled");
    expect(diagnostics).toEqual([]);
    expect(plugins).toHaveLength(1);
    expect(plugins[0].manifest.agent).toEqual(codingAgentManifest);
    expect(plugins[0].manifest.contracts?.provides?.map((provide) => provide.id)).toEqual([
      "duya.harness.worker/v1",
      "duya.harness.review/v1",
    ]);
    expect(new Set(plugins[0].manifest.contracts?.provides?.map((provide) => provide.harnessName))).toEqual(
      new Set(["duya-coding"]),
    );
    expect(plugins[0].manifest.contributes?.tui?.entry).toBe("./dist/tui/index.js");
    expect(pkg.exports["./duya-plugin.json"]).toBe("./duya-plugin.json");
    expect(pkg.exports["./tui-extension"].import).toBe("./dist/tui/index.js");
    expect(pkg.dependencies["@duya/tui"]).toBeUndefined();
    expect(pkg.peerDependenciesMeta["@duya/tui"].optional).toBe(true);
  });

  it("keeps the Coding TUI dependencies in the TUI entry", () => {
    const tuiSource = fs.readFileSync(path.join(SRC_DIR, "tui", "index.ts"), "utf8");
    const publicTuiDependencies = [
      "@duya-ai/protocol", "@duya/tui", "../protocol.js",
      "../presentation/commands.js", "../presentation/mention-inventory.js", "../permissions/types.js", "../presentation/index.js", "../wire/model-context.js", "../wire/commands.js", "../wire/mcp-install.js",
    ];
    for (const specifier of extractImportSpecifiers(tuiSource)) {
      expect(
        specifier.startsWith("./") || publicTuiDependencies.includes(specifier),
        `Coding TUI imports disallowed specifier: ${specifier}`,
      ).toBe(true);
    }
    for (const entry of fs.readdirSync(path.join(SRC_DIR, "engine"), { recursive: true })) {
      if (!entry.endsWith(".ts") || entry.endsWith(".test.ts")) continue;
      const source = fs.readFileSync(path.join(SRC_DIR, "engine", entry), "utf8");
      expect(source).not.toMatch(/["'][^"']*(?:@duya\/tui|\/tui\/)/);
    }
  });

  it("keeps the Coding UI decoupled from product shells and host internals", () => {
    for (const entry of fs.readdirSync(path.join(SRC_DIR, "ui"), { recursive: true })) {
      if ((!entry.endsWith(".ts") && !entry.endsWith(".tsx")) || /\.test\.tsx?$/.test(entry)) continue;
      const source = fs.readFileSync(path.join(SRC_DIR, "ui", entry), "utf8");
      expect(source, `ui/${entry}`).not.toMatch(/["']@duya\/(?:client(?:-sdk)?|tui|cli|desktop|web)(?:\/|["'])/);
    }
  });
});
