import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveProviderWorkerLaunch } from "./provider-worker-launch";
import { resolveDesktopNodeRuntime } from "./node-runtime";

it("uses the unpackaged POSIX worker only when a build produced it", () => {
  const desktopBundleDir = mkdtempSync(join(tmpdir(), "duya-worker-launch-"));
  const runtime = resolveDesktopNodeRuntime({ isPackaged: false, execPath: "/local/Electron", env: {} });
  try {
    const input = { platform: "darwin" as const, isPackaged: false, desktopBundleDir, runtime };
    expect(resolveProviderWorkerLaunch(input)).toBeUndefined();
    const workerDir = join(desktopBundleDir, "posix-provider");
    mkdirSync(workerDir);
    const entrypoint = join(workerDir, "provider-worker.cjs");
    writeFileSync(entrypoint, "// fixture");
    expect(resolveProviderWorkerLaunch(input)).toEqual({
      program: "/local/Electron", entrypoint, env: { ELECTRON_RUN_AS_NODE: "1" },
    });
    expect(resolveProviderWorkerLaunch({ ...input, platform: "win32" })).toBeUndefined();
  } finally {
    rmSync(desktopBundleDir, { recursive: true, force: true });
  }
});

it("leaves packaged worker lookup tied to the application resources", () => {
  const resourcesPath = join(tmpdir(), "resources");
  expect(resolveProviderWorkerLaunch({
    platform: "darwin", isPackaged: true, resourcesPath, desktopBundleDir: "/dev-build",
    runtime: { program: "/Duya", env: { ELECTRON_RUN_AS_NODE: "1" } },
  })?.entrypoint).toBe(join(resourcesPath, "bin", "provider-worker.cjs"));
});
