import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      results.push(full);
    }
  }
  return results;
}

function extractImportSpecifiers(source: string): string[] {
  const specs: string[] = [];
  const re = /(?:import|export)\s+(?:type\s+)?(?:[^"'`]*?\s+from\s+)?["']([^"']+)["']/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    if (match[1]) specs.push(match[1]);
  }
  return specs;
}

function resolveImportTarget(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  return path.resolve(path.dirname(fromFile), specifier).replace(/\.js$/, ".ts");
}

describe("Harness 4-layer architecture boundaries", () => {
  it("keeps browser-safe contract files free of node:*, runtime/, kits/, extensions/, and SDKs", () => {
    const browserSafeFiles = [
      path.join(SRC_DIR, "protocol.ts"),
      ...collectTsFiles(path.join(SRC_DIR, "traits")),
    ];

    for (const file of browserSafeFiles) {
      const specs = extractImportSpecifiers(fs.readFileSync(file, "utf8"));
      for (const spec of specs) {
        expect(spec.startsWith("node:"), `${file} imports ${spec}`).toBe(false);
        expect(spec, `${file} imports ${spec}`).not.toBe("@duya/harness-sdk");
        expect(spec, `${file} imports ${spec}`).not.toBe("@duya/ai/provider");
        const resolved = resolveImportTarget(file, spec);
        if (resolved) {
          const rel = path.relative(SRC_DIR, resolved).replace(/\\/g, "/");
          expect(rel.startsWith("runtime/"), `${file} -> ${rel}`).toBe(false);
          expect(rel.startsWith("kits/"), `${file} -> ${rel}`).toBe(false);
          expect(rel.startsWith("extensions/"), `${file} -> ${rel}`).toBe(false);
        }
      }
    }
  });

  it("keeps extensions/types.ts free of node:*, runtime/, kits/, and agents/", () => {
    const file = path.join(SRC_DIR, "extensions/types.ts");
    const specs = extractImportSpecifiers(fs.readFileSync(file, "utf8"));
    for (const spec of specs) {
      expect(spec.startsWith("node:")).toBe(false);
      const resolved = resolveImportTarget(file, spec);
      if (resolved) {
        const rel = path.relative(SRC_DIR, resolved).replace(/\\/g, "/");
        expect(rel.startsWith("runtime/")).toBe(false);
        expect(rel.startsWith("kits/")).toBe(false);
        expect(rel.startsWith("agents/")).toBe(false);
      }
    }
  });

  it("keeps runtime/ strictly free of traits/, kits/, and agents/", () => {
    const runtimeFiles = collectTsFiles(path.join(SRC_DIR, "runtime"));
    for (const file of runtimeFiles) {
      const specs = extractImportSpecifiers(fs.readFileSync(file, "utf8"));
      for (const spec of specs) {
        const resolved = resolveImportTarget(file, spec);
        if (resolved) {
          const rel = path.relative(SRC_DIR, resolved).replace(/\\/g, "/");
          expect(rel.startsWith("traits/"), `${file} -> ${rel}`).toBe(false);
          expect(rel.startsWith("kits/"), `${file} -> ${rel}`).toBe(false);
          expect(rel.startsWith("agents/"), `${file} -> ${rel}`).toBe(false);
        }
      }
    }
  });

  it("keeps kits/ strictly free of runtime/ and agents/", () => {
    const kitFiles = collectTsFiles(path.join(SRC_DIR, "kits"));
    for (const file of kitFiles) {
      const specs = extractImportSpecifiers(fs.readFileSync(file, "utf8"));
      for (const spec of specs) {
        const resolved = resolveImportTarget(file, spec);
        if (resolved) {
          const rel = path.relative(SRC_DIR, resolved).replace(/\\/g, "/");
          expect(rel.startsWith("runtime/"), `${file} -> ${rel}`).toBe(false);
          expect(rel.startsWith("agents/"), `${file} -> ${rel}`).toBe(false);
        }
      }
    }
  });

  it("contains no built-in agents inside the harness framework package", () => {
    expect(fs.existsSync(path.join(SRC_DIR, "agents"))).toBe(false);
  });
});
