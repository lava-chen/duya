import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HarnessCommandRegistration } from "@duya/client/host";
import { buildClientActivationPlanFromDisk } from "@duya/plugin/node";
import pkg from "../package.json" with { type: "json" };

const require = createRequire(import.meta.url);
const CLI_PACKAGE_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

interface CliDistributionManifest {
  readonly duya?: {
    readonly defaultProtocol?: string;
    readonly bundledPlugins?: ReadonlyArray<string>;
  };
}

export function getDefaultProtocol(): string | null {
  const manifest = pkg as CliDistributionManifest;
  const proto = manifest.duya?.defaultProtocol;
  return typeof proto === "string" && proto.length > 0 ? proto : null;
}

/**
 * Resolves bundled plugin directories from:
 * 1. `DUYA_BUNDLED_PLUGINS_DIR` env override (empty string disables bundled plugins),
 * 2. `<cliRoot>/bundled-plugins` (standalone packaged layout), and
 * 3. `package.json` `duya.bundledPlugins` package names resolved via Node module resolution.
 */
export function resolveBundledPluginDirs(): string[] {
  const envOverride = process.env.DUYA_BUNDLED_PLUGINS_DIR;
  if (envOverride !== undefined) {
    return envOverride
      .split(path.delimiter)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }

  const dirs: string[] = [];
  const staticBundledDir = path.join(CLI_PACKAGE_ROOT, "bundled-plugins");
  if (existsSync(staticBundledDir)) {
    dirs.push(staticBundledDir);
  }

  const manifest = pkg as CliDistributionManifest;
  for (const pkgName of manifest.duya?.bundledPlugins ?? []) {
    try {
      const pkgJsonPath = require.resolve(`${pkgName}/package.json`);
      dirs.push(path.dirname(pkgJsonPath));
      continue;
    } catch {
      // Fallback for packages that export `./duya-plugin.json` without `./package.json`.
    }
    try {
      const pluginJsonPath = require.resolve(`${pkgName}/duya-plugin.json`);
      dirs.push(path.dirname(pluginJsonPath));
    } catch {
      // Distribution plugin package not installed; omit cleanly so core degrades gracefully.
    }
  }

  return [...new Set(dirs)];
}

export interface CliDistributionContext {
  readonly bundledPluginDirs: ReadonlyArray<string>;
  readonly harnesses: HarnessCommandRegistration[];
  readonly defaultHarnessName: string | null;
  readonly defaultProtocol: string | null;
  readonly defaultTraits: ReadonlyArray<string>;
}

/**
 * Composition root helper: discovers bundled + user + workspace harness plugins
 * without importing any concrete `@duya/agent-*` module in CLI/TUI/Host code.
 */
export function resolveCliDistribution(options: {
  dataDir?: string;
  cwd?: string;
}): CliDistributionContext {
  const bundledPluginDirs = resolveBundledPluginDirs();
  const discovered = buildClientActivationPlanFromDisk({
    target: "tui",
    dataDir: options.dataDir,
    cwd: options.cwd,
    bundledPluginDirs,
  });

  const planHarnesses = discovered.plan.harnesses ?? [];
  const harnesses: HarnessCommandRegistration[] = planHarnesses.map((h) => ({
    name: h.harnessId,
    spec: {
      type: "command",
      program: h.program ?? process.execPath,
      args: [h.entry, ...(h.args ?? [])],
      cwd: null,
      env: {},
    },
  }));

  const preferredId = discovered.plan.bindings?.harness;
  const selected =
    (preferredId ? planHarnesses.find((h) => h.harnessId === preferredId) : undefined) ??
    planHarnesses[0];

  return {
    bundledPluginDirs,
    harnesses,
    defaultHarnessName: selected?.harnessId ?? null,
    defaultProtocol: selected?.protocol ?? getDefaultProtocol(),
    defaultTraits: selected?.traits ?? [],
  };
}
