#!/usr/bin/env node
/**
 * Verifies that the single publishable Duya SDK package is genuinely standalone:
 * 1. Validates required npm publish metadata and non-private status.
 * 2. Runs `npm pack` and extracts the tarball into an isolated `node_modules`.
 * 3. Imports every public entry point with plain Node.
 * 4. Type-checks a consumer against the packed declarations.
 * 5. Rejects any leftover `@duya/*` runtime or type dependency.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readWorkspaces, repoRoot } from "./workspaces.mjs";

const PUBLISHABLE_PACKAGES = ["duya-sdk"];

const workspaces = readWorkspaces();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-pack-verify-"));
const packDir = path.join(tmpDir, "tarballs");
const installDir = path.join(tmpDir, "consumer");
const nodeModulesDir = path.join(installDir, "node_modules");
fs.mkdirSync(packDir, { recursive: true });
fs.mkdirSync(nodeModulesDir, { recursive: true });

function* walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(target);
    else yield target;
  }
}

try {
  for (const name of PUBLISHABLE_PACKAGES) {
    const workspace = workspaces.get(name);
    if (!workspace) throw new Error(`Unknown workspace: ${name}`);
    const { manifest, directory } = workspace;

    if (manifest.private) {
      throw new Error(`${name} is still marked private: true`);
    }
    for (const field of ["version", "description", "license", "repository", "files", "exports", "engines"]) {
      if (!manifest[field]) {
        throw new Error(`${name} (${directory}/package.json) is missing required field: ${field}`);
      }
    }
    if (typeof manifest.engines?.node !== "string" || manifest.engines.node.trim() === "") {
      throw new Error(`${name} (${directory}/package.json) must declare engines.node`);
    }
    if (Object.keys(manifest.dependencies ?? {}).length > 0) {
      throw new Error(`${name} must not declare runtime dependencies: ${JSON.stringify(manifest.dependencies)}`);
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

    for (const entry of fs.readdirSync(targetDir)) {
      if (entry !== "dist" && entry !== "package.json") {
        throw new Error(`${name} tarball contains unexpected top-level entry: ${entry}`);
      }
    }
    for (const file of walk(path.join(targetDir, "dist"))) {
      if (!file.endsWith(".js") && !file.endsWith(".d.ts")) continue;
      const content = fs.readFileSync(file, "utf8");
      if (/(?:from|import)\s*\(?\s*["']@duya\//.test(content)) {
        throw new Error(`${name} still references a private package from ${file}`);
      }
    }
    process.stdout.write(`[verify-standalone] packed & unpacked ${name} (${tgzName})\n`);
  }

  fs.writeFileSync(
    path.join(installDir, "package.json"),
    JSON.stringify({ name: "duya-standalone-smoke", private: true, type: "module" }, null, 2),
  );

  const smokeScript = path.join(installDir, "smoke.mjs");
  fs.writeFileSync(
    smokeScript,
    `
import assert from "node:assert/strict";

const sdk = await import("duya-sdk");
assert.equal(typeof sdk.connectHarness, "function");
assert.equal(typeof sdk.runAgent, "function");

const kernel = await import("duya-sdk/kernel");
assert.equal(typeof kernel.protocol.PROTOCOL_VERSION, "string");
assert.equal(typeof kernel.protocol.loadProtocolSchema, "function");
assert.equal(kernel.protocol.loadProtocolSchema().title, "ProtocolSchemaBundle");
assert.equal(typeof kernel.client.KernelClient, "function");
assert.equal(typeof kernel.client.connectClient, "function");

console.log("[verify-standalone] runtime exports ok");
`,
  );
  execFileSync(process.execPath, [smokeScript], { cwd: installDir, stdio: "inherit" });

  const consumerScript = path.join(installDir, "consumer.ts");
  fs.writeFileSync(
    consumerScript,
    `
import { connectHarness, runAgent, type HarnessConnection } from "duya-sdk";
import { client, protocol } from "duya-sdk/kernel";

const version: string = protocol.PROTOCOL_VERSION;
const connect: typeof connectHarness = connectHarness;
const run: typeof runAgent = runAgent;
const kernelClient: typeof client.KernelClient = client.KernelClient;
type Connection = HarnessConnection;
void version;
void connect;
void run;
void kernelClient;
export type { Connection };
`,
  );
  execFileSync(
    process.execPath,
    [
      path.join(repoRoot, "node_modules/typescript/bin/tsc"),
      "--noEmit",
      "--strict",
      "--skipLibCheck",
      "--module",
      "nodenext",
      "--moduleResolution",
      "nodenext",
      "--target",
      "es2022",
      "--typeRoots",
      path.join(repoRoot, "node_modules/@types"),
      "--types",
      "node",
      consumerScript,
    ],
    { cwd: installDir, stdio: "inherit" },
  );

  console.log("[verify-standalone] package is self-contained at runtime and type level.");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
