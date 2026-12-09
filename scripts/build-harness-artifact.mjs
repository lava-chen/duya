import { build } from "esbuild";
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parsePluginManifest } from "@duya/plugin";
import { resolvePluginEntryPath } from "@duya/plugin/node";

const [sourceArg, destinationArg, ...extra] = process.argv.slice(2);
if (!sourceArg || !destinationArg || extra.length) {
  throw new Error("Usage: node scripts/build-harness-artifact.mjs <built-plugin-directory> <new-artifact-directory>");
}
const source = path.resolve(sourceArg);
const destination = path.resolve(destinationArg);
const manifest = parsePluginManifest(JSON.parse(await readFile(path.join(source, "duya-plugin.json"), "utf8")));
const agent = manifest.agent;
const [entry, ...args] = agent?.entrypoint.args ?? [];
if (agent?.entrypoint.program !== "node" || !entry?.startsWith("./")) {
  throw new Error("This builder requires a Node Harness with a plugin-relative entrypoint.");
}

await mkdir(path.dirname(destination), { recursive: true });
const staging = await mkdtemp(path.join(path.dirname(destination), ".harness-artifact-"));
try {
  const bundle = async (input, output) => {
    const entryPoint = resolvePluginEntryPath(source, input);
    if (!entryPoint) throw new Error(`Missing or escaping plugin entry ${input}`);
    await build({
      entryPoints: [entryPoint],
      outfile: path.join(staging, output),
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node22",
      banner: { js: 'import { createRequire as artifactRequire } from "node:module"; const require = artifactRequire(import.meta.url);' },
    });
    return `./${output}`;
  };
  agent.entrypoint.args = [await bundle(entry, "harness.mjs"), ...args];
  if (agent.client) agent.client.entry = await bundle(agent.client.entry, "client.mjs");
  if (manifest.contributes?.tui) {
    manifest.contributes.tui.entry = await bundle(manifest.contributes.tui.entry, "tui.mjs");
  }
  for (const [index, worker] of (manifest.contributes?.workerHarnesses ?? []).entries()) {
    worker.entry = await bundle(worker.entry, `worker-${index}.mjs`);
  }
  // Browser source entries need a separate browser build for the target client.
  if (manifest.contributes?.ui?.trustTier === "in-process-trusted") delete manifest.contributes.ui;
  const assets = [
    ...(manifest.contributes?.themes ?? []).map(theme => theme.tokens),
    ...(manifest.contributes?.ui ? [manifest.contributes.ui.entry, manifest.contributes.ui.icon, ...manifest.contributes.ui.assets ?? []] : []),
  ];
  for (const relative of new Set(assets.filter(Boolean))) {
    const file = resolvePluginEntryPath(source, relative);
    if (!file) throw new Error(`Missing or escaping plugin asset ${relative}`);
    await mkdir(path.dirname(path.join(staging, relative)), { recursive: true });
    await cp(file, path.join(staging, relative), { force: false, errorOnExist: true });
  }
  await writeFile(path.join(staging, "duya-plugin.json"), JSON.stringify(manifest, null, 2) + "\n");
  await rename(staging, destination);
} finally {
  await rm(staging, { recursive: true, force: true });
}
