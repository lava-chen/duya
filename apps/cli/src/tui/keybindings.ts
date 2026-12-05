export type TuiActionId =
  | "sessions"
  | "settings"
  | "new-session"
  | "toggle-raw"
  | "toggle-theme"
  | "detach-bash"
  | "cancel"
  | "scroll-up"
  | "scroll-down"
  | "quit";

export interface KeybindingDef {
  readonly id: TuiActionId;
  readonly description: string;
  readonly chord: string;
}

export interface KeyPressLike {
  name?: string;
  sequence?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
}

export const DEFAULT_KEYBINDINGS: ReadonlyArray<KeybindingDef> = [
  { id: "sessions", description: "Open Session picker", chord: "Ctrl+S" },
  { id: "settings", description: "Open Settings & keybindings", chord: "Ctrl+O" },
  { id: "new-session", description: "Create new Coding session", chord: "Ctrl+N" },
  { id: "toggle-raw", description: "Toggle Raw Inspector view", chord: "Ctrl+R" },
  { id: "toggle-theme", description: "Toggle Dark / Light palette", chord: "Ctrl+T" },
  { id: "detach-bash", description: "Send foreground Bash to background", chord: "Ctrl+B" },
  { id: "cancel", description: "Cancel active turn / close overlay", chord: "Esc" },
  { id: "scroll-up", description: "Scroll timeline up", chord: "PageUp" },
  { id: "scroll-down", description: "Scroll timeline down", chord: "PageDown" },
  { id: "quit", description: "Exit Duya TUI", chord: "Ctrl+C" },
];

const RESERVED_CHORDS = new Set(["Ctrl+C", "Enter", "Esc"]);

export function normalizeChord(raw: string): string | null {
  let rest = raw.trim();
  if (!rest || rest.length > 24 || /[\s\x00-\x1f]/.test(rest)) return null;

  let ctrl = false;
  let alt = false;
  let shift = false;

  while (true) {
    const lower = rest.toLowerCase();
    if (lower.startsWith("ctrl+") || lower.startsWith("c-")) {
      ctrl = true;
      rest = rest.slice(lower.startsWith("ctrl+") ? 5 : 2);
    } else if (lower.startsWith("alt+") || lower.startsWith("m-") || lower.startsWith("meta+")) {
      alt = true;
      rest = rest.slice(lower.startsWith("m-") ? 2 : lower.startsWith("alt+") ? 4 : 5);
    } else if (lower.startsWith("shift+") || lower.startsWith("s-")) {
      shift = true;
      rest = rest.slice(lower.startsWith("shift+") ? 6 : 2);
    } else {
      break;
    }
  }

  if (!rest) return null;
  const keyNorm =
    rest.length === 1
      ? rest.toUpperCase()
      : rest.charAt(0).toUpperCase() + rest.slice(1);

  const parts: string[] = [];
  if (ctrl) parts.push("Ctrl");
  if (alt) parts.push("Alt");
  if (shift) parts.push("Shift");
  parts.push(keyNorm);
  return parts.join("+");
}

export function loadKeybindings(
  env: NodeJS.ProcessEnv = process.env,
): KeybindingDef[] {
  return DEFAULT_KEYBINDINGS.map((def) => {
    if (RESERVED_CHORDS.has(def.chord)) return def;
    const envKey = `DUYA_TUI_KEY_${def.id.toUpperCase().replace(/-/g, "_")}`;
    const rawOverride = env[envKey];
    if (!rawOverride) return def;
    const normalized = normalizeChord(rawOverride);
    if (!normalized || RESERVED_CHORDS.has(normalized)) return def;
    return { ...def, chord: normalized };
  });
}

export function formatKeyEvent(key: KeyPressLike): string | null {
  const name = key.name;
  if (!name) return null;

  const normalizedName =
    name === "escape"
      ? "Esc"
      : name === "return" || name === "enter"
        ? "Enter"
        : name === "pageup"
          ? "PageUp"
          : name === "pagedown"
            ? "PageDown"
            : name.length === 1
              ? name.toUpperCase()
              : name.charAt(0).toUpperCase() + name.slice(1);

  const parts: string[] = [];
  if (key.ctrl) parts.push("Ctrl");
  if (key.meta) parts.push("Alt");
  if (key.shift) parts.push("Shift");
  parts.push(normalizedName);
  return parts.join("+");
}

export function matchKeyAction(
  key: KeyPressLike,
  bindings: ReadonlyArray<KeybindingDef>,
): TuiActionId | null {
  const chord = formatKeyEvent(key);
  if (!chord) return null;
  const found = bindings.find((b) => b.chord === chord);
  return found ? found.id : null;
}
