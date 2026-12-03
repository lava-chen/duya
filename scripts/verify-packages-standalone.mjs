#!/usr/bin/env node
/**
 * Verifies that every publishable Duya package is genuinely standalone:
 * 1. Validates required npm publish metadata and non-private status.
 * 2. Runs `npm pack` on each publishable package.
 * 3. Extracts every tarball into an isolated temporary `node_modules` tree.
 * 4. Runs a clean Node ESM import smoke test against all public exports
 *    (and verifies `@duya/agent-coding` resolves its own packed bin with zero
 *    monorepo relative paths).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readWorkspaces, repoRoot, workspaceClosure } from "./workspaces.mjs";

const PUBLISHABLE_PACKAGES = [
  "@duya/protocol",
  "@duya/harness-sdk",
  "@duya/client-sdk",
  "@duya/ai",
  "@duya/harness",
  "@duya/tui-sdk",
  "@duya/mcp",
  "@duya/agent-coding",
  "@duya/client",
  "duya-sdk",
];

const SMOKE_IMPORTS = [
  "@duya/protocol",
  "@duya/harness-sdk",
  "@duya/client-sdk",
  "@duya/client-sdk/ws",
  "@duya/ai",
  "@duya/ai/schema",
  "@duya/ai/provider",
  "@duya/ai/catalog",
  "@duya/ai/auth",
  "@duya/harness",
  "@duya/harness/protocol",
  "@duya/harness/kits",
  "@duya/harness/traits/conversation",
  "@duya/harness/traits/artifacts",
  "@duya/harness/extensions",
  "@duya/harness/runtime",
  "@duya/harness/kits/model",
  "@duya/harness/kits/tools",
  "@duya/harness/kits/entries",
  "@duya/harness/kits/react",
  "@duya/harness/kits/tools/coding",
  "@duya/harness/kits/context/truncation",
  "@duya/tui-sdk",
  "@duya/agent-coding",
  "@duya/agent-coding/protocol",
  "@duya/agent-coding/tui-extension",
  "@duya/client",
  "@duya/client/host",
  "duya-sdk",
  "duya-sdk/kernel",
];

const workspaces = readWorkspaces();
const targetPackages = PUBLISHABLE_PACKAGES.filter((name) => workspaces.has(name));
const ordered = workspaceClosure(workspaces, targetPackages);

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-pack-verify-"));
const packDir = path.join(tmpDir, "tarballs");
const installDir = path.join(tmpDir, "consumer");
const nodeModulesDir = path.join(installDir, "node_modules");
fs.mkdirSync(packDir, { recursive: true });
fs.mkdirSync(nodeModulesDir, { recursive: true });

try {
  const packedNames = new Set();
  for (const [name, ws] of ordered) {
    const { manifest, directory } = ws;

    if (targetPackages.includes(name)) {
      if (manifest.private) {
        throw new Error(`${name} is still marked private: true`);
      }
      for (const field of ["version", "description", "license", "repository", "files", "exports"]) {
        if (!manifest[field]) {
          throw new Error(`${name} (${directory}/package.json) is missing required field: ${field}`);
        }
      }
    }

    const pkgDir = path.join(repoRoot, directory);
    const tgzName = execFileSync(
      "npm",
      ["pack", "--silent", "--pack-destination", packDir],
      {
        cwd: pkgDir,
        encoding: "utf8",
        env: { ...process.env, npm_config_cache: path.join(tmpDir, "npm-cache") },
      },
    )
      .trim()
      .split(/\r?\n/)
      .pop();
    if (!tgzName) throw new Error(`npm pack produced no tarball for ${name}`);

    const targetDir = path.join(nodeModulesDir, ...name.split("/"));
    fs.mkdirSync(targetDir, { recursive: true });
    execFileSync("tar", ["-xzf", path.join(packDir, tgzName), "--strip-components=1", "-C", targetDir]);
    packedNames.add(name);
    process.stdout.write(`[verify-standalone] packed & unpacked ${name} (${tgzName})\n`);
  }

  const activeSmokeImports = SMOKE_IMPORTS.filter((spec) => {
    const parts = spec.split("/");
    const pkgName = spec.startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0];
    return packedNames.has(pkgName);
  });

  fs.writeFileSync(
    path.join(installDir, "package.json"),
    JSON.stringify({ name: "duya-standalone-smoke", private: true, type: "module" }, null, 2),
  );

  const smokeScript = path.join(installDir, "smoke.mjs");
  fs.writeFileSync(
    smokeScript,
    `
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const specifiers = ${JSON.stringify(activeSmokeImports, null, 2)};
for (const spec of specifiers) {
  const mod = await import(spec);
  assert.ok(mod && typeof mod === "object", "Expected module object for " + spec);
}

const coding = await import("@duya/agent-coding");
const binPath = coding.resolveCodingAgentBin();
assert.ok(fs.existsSync(binPath), "resolveCodingAgentBin() must exist: " + binPath);
assert.ok(
  binPath.startsWith(path.resolve(${JSON.stringify(nodeModulesDir)})),
  "resolveCodingAgentBin() must resolve inside unpacked node_modules, got: " + binPath,
);

const harness = coding.resolveCodingAgentHarness({ idleMs: 5000 });
assert.equal(harness.name, "duya-coding");
assert.equal(harness.spec.type, "command");
assert.equal(harness.spec.args[0], binPath);
assert.deepEqual(harness.spec.args.slice(1), ["--idle-ms", "5000"]);

const clientHost = await import("@duya/client/host");
assert.equal(typeof clientHost.ensureLocalHost, "function");

console.log("[verify-standalone] verified " + specifiers.length + " public exports and standalone bin resolution.");
`,
  );

  execFileSync(process.execPath, [smokeScript], { cwd: installDir, stdio: "inherit" });
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
