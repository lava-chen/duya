import type { DuyaSurface } from "./types.js";

const SURFACE_LABELS: Record<DuyaSurface, string> = {
  cli: "CLI",
  tui: "terminal UI (TUI)",
  desktop: "desktop app",
  web: "web app",
};

function isDuyaSurface(value: string | undefined): value is DuyaSurface {
  return value === "cli" || value === "tui" || value === "desktop" || value === "web";
}

/**
 * Resolves the interaction surface from the host environment.
 *
 * Hosts set `DUYA_SURFACE` explicitly; CLI is the safe default for direct
 * binary usage or launchers that predate the variable.
 */
export function detectDuyaSurface(env: NodeJS.ProcessEnv = process.env): DuyaSurface {
  const explicit = env.DUYA_SURFACE?.trim().toLowerCase();
  return isDuyaSurface(explicit) ? explicit : "cli";
}

export function surfaceLabel(surface: DuyaSurface): string {
  return SURFACE_LABELS[surface];
}
