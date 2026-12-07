import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { ensureLocalHost, defaultDataDir } from "@duya/client/host";
import { resolveContractBindings } from "@duya/plugin";
import {
  discoverPluginsInDir, resolveActiveHarnessRegistrations,
  resolveBundledWorkerHarnesses, resolvePluginEntryPath,
} from "@duya/plugin/node";

const packageFile = new URL("../package.json", import.meta.url);
const require = createRequire(packageFile);

/** Compose the development Kernel from the Desktop distribution manifest. */
export async function preparePluginDev(options = {}) {
  const { duya } = JSON.parse(readFileSync(packageFile, "utf8"));
  const plugins = (duya?.bundledPlugins ?? []).flatMap(name => {
    const manifest = require.resolve(`${name}/duya-plugin.json`);
    return discoverPluginsInDir(path.dirname(manifest), "bundled").plugins;
  });
  const resolution = resolveContractBindings({ plugins, resolveEntryPath: resolvePluginEntryPath });
  const active = resolveActiveHarnessRegistrations({ plugins, resolution });
  const workers = resolveBundledWorkerHarnesses(plugins, active);
  return ensureLocalHost({
    dataDir: process.env.DUYA_DATA_ROOT?.trim() || defaultDataDir(),
    socketPath: process.env.DUYA_KERNEL_SOCKET?.trim() || undefined,
    harnesses: [...active, ...workers].map(({ name, spec, contractSlots }) => ({ name, spec, contractSlots })),
    defaultHarnessName: duya?.defaultHarness ?? null,
    ...options,
  });
}
