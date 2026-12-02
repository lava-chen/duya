import type { LocalHostHandle } from "@duya/client/host";
import { runTuiApp } from "../tui/app.js";
import type { ThemeName } from "../tui/theme.js";

export interface InteractiveModeOptions {
  host: LocalHostHandle;
  cwd: string;
  actorId?: string | null;
  autoApproveProcess?: boolean;
  theme?: ThemeName;
}

export async function runInteractiveMode(options: InteractiveModeOptions): Promise<void> {
  await runTuiApp(options);
}
