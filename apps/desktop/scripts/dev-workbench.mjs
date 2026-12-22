import { spawn } from "node:child_process";
import { watch } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { prepareDesktopDev } from "../../../scripts/desktop-dev-build.mjs";
import { repoRoot } from "../../../scripts/workspaces.mjs";

if (process.argv.includes("--prepare-only")) {
  const { changed } = await prepareDesktopDev();
  if (!changed.length) console.log("[desktop-dev] build outputs are current");
} else {
  await dev();
}

async function dev() {
  const appDir = fileURLToPath(new URL("../", import.meta.url));
  const require = createRequire(new URL("../package.json", import.meta.url));
  const port = process.env.DUYA_DEV_PORT ?? "3000";
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw new Error("Invalid DUYA_DEV_PORT");
  let stopping = false, pending = false, building = false, timer, desktop, waitOn;
  const watchers = new Map();
  const stoppingChildren = new WeakSet();
  const start = (args, name) => {
    const child = spawn(process.execPath, args, { cwd: appDir, stdio: "inherit" });
    child.on("error", error => { console.error(`[desktop-dev] ${name}: ${error.message}`); stop(1); });
    child.on("exit", (code, signal) => {
      if (!stoppingChildren.has(child)) stop(code ?? (signal ? 1 : 0));
    });
    return child;
  };
  const stopChild = child => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    stoppingChildren.add(child);
    return new Promise(resolve => {
      child.once("exit", resolve);
      child.kill("SIGTERM");
    });
  };
  const { watch: inputs } = await prepareDesktopDev();
  const renderer = start([join(dirname(require.resolve("vite/package.json")), "bin/vite.js"), "--config", "vite.config.ts",
    "--host", "127.0.0.1", "--port", port, "--strictPort"], "Vite");
  function stop(code = 0) {
    if (stopping) return;
    stopping = true;
    clearTimeout(timer);
    for (const watcher of watchers.values()) watcher.close();
    process.exitCode = code;
    void Promise.all([stopChild(desktop), stopChild(renderer), stopChild(waitOn)]);
  }
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => stop());

  const launch = () => start(["scripts/launch-workbench-electron.mjs", ...process.argv.slice(2)], "Electron");
  waitOn = start([join(dirname(require.resolve("wait-on/package.json")), "bin/wait-on"),
    "--timeout", "30000", `http-get://127.0.0.1:${port}`], "readiness");
  stoppingChildren.add(waitOn);
  const code = await new Promise(resolve => waitOn.once("exit", resolve));
  if (stopping) return;
  if (code !== 0) { stop(1); return; }
  desktop = launch();
  function watchInputs(paths) {
    for (const [path, watcher] of watchers) if (!paths.has(path)) {
      watcher.close();
      watchers.delete(path);
    }
    for (const path of paths) if (!watchers.has(path)) {
      try {
        const watcher = watch(join(repoRoot, path), (_event, filename) => {
          if (filename && /^(?:\.git|\.cache|node_modules|dist(?:-electron)?|target|.*\.tsbuildinfo)$/.test(filename)) return;
          pending = true;
          if (!building) {
            clearTimeout(timer);
            timer = setTimeout(rebuild, 350);
          }
        });
        watcher.on("error", () => { watcher.close(); watchers.delete(path); });
        watchers.set(path, watcher);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  }
  async function rebuild() {
    if (stopping || building) return;
    building = true;
    pending = false;
    try {
      const { changed, watch: paths } = await prepareDesktopDev();
      watchInputs(paths);
      if (changed.includes("kernel")) {
        console.log("[desktop-dev] Kernel rebuilt. A running shared Kernel is not replaced; restart it when it is idle to use the new binary.");
      }
      if (changed.some(name => name !== "kernel") && !stopping) {
        // Do not tear down the current window for a failed or renderer-only edit.
        await stopChild(desktop);
        if (!stopping) desktop = launch();
      }
    } catch (error) {
      console.error(`[desktop-dev] keeping current window: ${error.message}`);
    } finally {
      building = false;
      if (pending && !stopping) timer = setTimeout(rebuild, 350);
    }
  }
  watchInputs(inputs);
}
