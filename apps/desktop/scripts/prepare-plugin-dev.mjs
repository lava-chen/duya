import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { ensureLocalHost, defaultDataDir } from "@duya/client/host";
import { resolveLocalHarnesses } from "@duya/plugin/node";

const packageFile = new URL("../package.json", import.meta.url);
const require = createRequire(packageFile);

/** Compose the development Kernel from the Desktop distribution manifest. */
export async function preparePluginDev(options = {}) {
  const { duya } = JSON.parse(readFileSync(packageFile, "utf8"));
  const dataDir = options.dataDir ?? (process.env.DUYA_DATA_ROOT?.trim() || defaultDataDir());
  const bundledPluginDirs = (duya?.bundledPlugins ?? []).map(name =>
    path.dirname(require.resolve(`${name}/duya-plugin.json`)));
  const { agents, workers, defaultHarnessName } = resolveLocalHarnesses({
    dataDir, cwd: process.cwd(), bundledPluginDirs, defaultHarness: duya?.defaultHarness,
  });
  return ensureLocalHost({
    dataDir,
    socketPath: process.env.DUYA_KERNEL_SOCKET?.trim() || undefined,
    harnesses: [...agents, ...workers],
    defaultHarnessName,
    deferWorkspaceCodegraph: true,
    ...options,
  });
}
