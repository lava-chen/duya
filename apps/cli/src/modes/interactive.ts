import { runTuiApp, type RunTuiAppOptions } from "../tui/app.js";

export async function runInteractiveMode(options: RunTuiAppOptions): Promise<void> {
  await runTuiApp(options);
}
