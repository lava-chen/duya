export interface TerminalCapabilities { hyperlinks: boolean; images: "kitty" | "iterm2" | null }

export function terminalCapabilities(env: Readonly<Record<string, string | undefined>>): TerminalCapabilities {
  const multiplexed = Boolean(env.TMUX || env.STY || env.TERM?.startsWith("screen"));
  const program = env.TERM_PROGRAM?.toLowerCase() ?? "";
  const kitty = Boolean(env.KITTY_WINDOW_ID || env.TERM === "xterm-kitty" || env.GHOSTTY_RESOURCES_DIR || program === "ghostty" || program === "wezterm");
  const iterm = program === "iterm.app";
  let hyperlinks = !multiplexed && Boolean(kitty || iterm || env.WT_SESSION || env.VTE_VERSION || program === "vscode");
  let images: TerminalCapabilities["images"] = multiplexed ? null : kitty ? "kitty" : iterm ? "iterm2" : null;
  if (env.DUYA_HYPERLINKS === "1" || env.DUYA_HYPERLINKS === "true") hyperlinks = true;
  if (env.DUYA_HYPERLINKS === "0" || env.DUYA_HYPERLINKS === "false") hyperlinks = false;
  if (env.DUYA_IMAGES === "kitty" || env.DUYA_IMAGES === "iterm2") images = env.DUYA_IMAGES;
  if (env.DUYA_IMAGES === "none") images = null;
  return { hyperlinks, images };
}
