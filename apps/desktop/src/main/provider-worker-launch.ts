import { existsSync } from "node:fs";
import { join } from "node:path";
import type { DesktopNodeRuntime } from "./node-runtime";

export function resolveProviderWorkerLaunch(options: {
  platform: NodeJS.Platform;
  isPackaged: boolean;
  resourcesPath?: string;
  desktopBundleDir: string;
  runtime: DesktopNodeRuntime;
}) {
  if (options.platform === "win32") return undefined;
  const candidate = options.isPackaged
    ? (options.resourcesPath ? join(options.resourcesPath, "bin", "provider-worker.cjs") : undefined)
    : join(options.desktopBundleDir, "posix-provider", "provider-worker.cjs");
  if (!candidate || (!options.isPackaged && !existsSync(candidate))) return undefined;
  return { program: options.runtime.program, entrypoint: candidate, env: options.runtime.env };
}
