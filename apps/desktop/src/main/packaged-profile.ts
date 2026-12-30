import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";

interface ProfileApp {
  isPackaged: boolean;
  getAppPath(): string;
  getPath(name: "exe"): string;
  setPath(name: "userData" | "sessionData", value: string): void;
}

const PROFILES = [
  { profile: "linux-rpm-preview-v1", executable: "duya-preview", desktop: "duya-preview.desktop", root: ".duya-preview-rpm" },
  { profile: "linux-rpm-isolated-v1", executable: "duya-desktop-new", desktop: "duya-desktop-new.desktop", root: ".duya-desktop-rpm" },
] as const;

function makePrivateDirectory(path: string) {
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const entry = lstatSync(path);
  if (!entry.isDirectory() || entry.uid !== process.getuid?.() || (entry.mode & 0o077) !== 0) {
    throw new Error("DUYA Preview requires a private user-owned profile directory.");
  }
}

export function applyPackagedProfile(app: ProfileApp) {
  if (!app.isPackaged || process.platform !== "linux") return;
  // This marker is embedded in the packaged app, not supplied by the launcher/environment.
  const metadata = JSON.parse(readFileSync(join(app.getAppPath(), "package.json"), "utf8"));
  const executable = basename(app.getPath("exe"));
  const selected = PROFILES.find(item => item.profile === metadata.duyaPackagedProfile);
  if (!selected && metadata.duyaPackagedProfile === undefined && !PROFILES.some(item => item.executable === executable)) return;
  if (!selected || selected.executable !== executable || metadata.desktopName !== selected.desktop) {
    throw new Error("DUYA package identity does not match its executable.");
  }
  const home = homedir();
  if (!isAbsolute(home)) throw new Error("DUYA Preview requires an absolute home directory.");
  const root = join(home, selected.root);
  const state = join(root, "state");
  const electron = join(root, "electron");
  const socket = join(state, "kernel.sock");
  // Linux sockaddr_un.sun_path is 108 bytes including its NUL terminator.
  if (Buffer.byteLength(socket) >= 108) throw new Error("DUYA Preview Kernel socket path exceeds the system limit.");
  for (const directory of [root, state, electron]) makePrivateDirectory(directory);
  app.setPath("userData", electron);
  app.setPath("sessionData", electron);
  // Kernel, Host and Live have different historical variable names. Give them one
  // explicit root and never attach this isolated package to an inherited Kernel.
  process.env.DUYA_DATA_ROOT = state;
  process.env.DUYA_DATA_DIR = state;
  process.env.DUYA_KERNEL_SOCKET = socket;
  delete process.env.DUYA_KERNEL_BIN;
  delete process.env.DUYA_KERNEL_WS_URL;
  delete process.env.DUYA_KERNEL_WS_TOKEN;
}
