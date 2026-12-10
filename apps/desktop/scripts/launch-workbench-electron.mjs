import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { preparePluginDev } from "./prepare-plugin-dev.mjs";

const require = createRequire(import.meta.url);
const main = fileURLToPath(new URL("../dist-electron/main.cjs", import.meta.url));
if (!process.env.DUYA_KERNELD_BIN && process.env.DUYA_KERNEL_BIN) {
  process.env.DUYA_KERNELD_BIN = process.env.DUYA_KERNEL_BIN;
}
let devHost;
if (!process.env.DUYA_KERNEL_WS_URL) {
  try {
    devHost = await preparePluginDev();
  } catch (error) {
    console.error("Could not prepare local plugin development:", error);
  }
}
const dispose = async () => {
  const handle = devHost;
  devHost = undefined;
  await handle?.dispose().catch(error => console.error("Desktop dev host cleanup failed:", error));
};
const electron = spawn(require("electron"), [main, ...process.argv.slice(2)], {
  env: { ...process.env, DUYA_WORKBENCH_DEV: "1", DUYA_DEV_LOCAL_HARNESSES: devHost ? "1" : "0" },
  stdio: "inherit",
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => { electron.kill(signal); });
}
electron.on("error", async (error) => {
  await dispose();
  console.error(error);
  process.exitCode = 1;
});
electron.on("exit", async (code, signal) => {
  await dispose(); process.exitCode = code ?? (signal ? 1 : 0); });
