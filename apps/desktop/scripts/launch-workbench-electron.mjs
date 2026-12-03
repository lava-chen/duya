import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const main = fileURLToPath(new URL("../dist-electron/workbench/main.cjs", import.meta.url));
const electron = spawn(require("electron"), [main, ...process.argv.slice(2)], {
  env: { ...process.env, DUYA_WORKBENCH_DEV: "1" },
  stdio: "inherit",
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => { electron.kill(signal); });
}
electron.on("error", (error) => {
  console.error(error);
  process.exitCode = 1;
});
electron.on("exit", (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
