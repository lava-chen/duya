import type { MarketplaceListing, MarketplacePort } from "@duya/plugin";
import { marketplaceInstallable, marketplaceMatches, marketplaceStatus, marketplaceText } from "../../../marketplace-display.js";
import { ANSI, paint, themeFor, truncateCols, wrapPlainText, type ThemeName } from "../../../theme.js";
import type { KeyPressLike } from "../../../keybindings.js";

type Mode = "list" | "detail" | "confirm";

function message(error: unknown): string {
  return marketplaceText(error instanceof Error ? error.message : "Marketplace request failed.");
}

export class MarketplaceBrowser {
  private items: readonly MarketplaceListing[] = [];
  private mode: Mode = "list";
  private query = "";
  private selected = 0;
  private detailOffset = 0;
  private pending: "load" | "install" | undefined;
  private notice = "";
  private revision = 0;

  constructor(
    private readonly port: MarketplacePort,
    private readonly invalidate: () => void,
  ) {}

  async open(query = "") {
    this.mode = "list";
    this.selected = 0;
    this.detailOffset = 0;
    this.query = marketplaceText(query).slice(0, 200);
    await this.refresh();
  }

  close() {
    this.revision++;
    this.pending = undefined;
  }

  private async refresh(announcement = "") {
    const revision = ++this.revision;
    const selectedId = this.filtered()[this.selected]?.id;
    this.pending = "load";
    this.notice = "";
    this.invalidate();
    try {
      const items = await this.port.list();
      if (revision !== this.revision) return;
      this.items = items;
      const filtered = this.filtered();
      const retained = selectedId ? filtered.findIndex(item => item.id === selectedId) : -1;
      this.selected = retained >= 0 ? retained : Math.min(this.selected, Math.max(0, filtered.length - 1));
      this.notice = announcement;
    } catch (error) {
      if (revision !== this.revision) return;
      this.notice = [announcement, message(error)].filter(Boolean).join(" ");
    } finally {
      if (revision === this.revision) {
        this.pending = undefined;
        this.invalidate();
      }
    }
  }

  private filtered(): readonly MarketplaceListing[] {
    return this.items.filter(item => marketplaceMatches(item, this.query));
  }

  insertText(text: string) {
    if (this.mode !== "list") return;
    this.query = (this.query + marketplaceText(text, false)).slice(0, 200);
    this.selected = 0;
    this.invalidate();
  }

  /** True asks the host shell to close the overlay. */
  async handleKey(key: KeyPressLike): Promise<boolean> {
    const name = key.name;
    const text = key.sequence;
    if (this.pending === "install") return false;
    if (name === "escape") {
      if (this.mode === "confirm") this.mode = "detail";
      else if (this.mode === "detail") this.mode = "list";
      else { this.close(); return true; }
      this.invalidate();
      return false;
    }
    if (key.ctrl && name === "r" && this.mode !== "confirm") {
      void this.refresh();
      return false;
    }
    const rows = this.filtered();
    const item = rows[this.selected];
    if (this.mode === "confirm") {
      if (text === "n") this.mode = "detail";
      else if (text === "y" && item && marketplaceInstallable(item)) {
        void this.install(item);
        return false;
      }
    } else if (this.mode === "detail") {
      if (text === "i" && item && marketplaceInstallable(item) && !this.pending) this.mode = "confirm";
      else if (name === "up" || name === "down" || name === "pageup" || name === "pagedown") {
        const step = { up: -1, down: 1, pageup: -10, pagedown: 10 }[name];
        this.detailOffset = Math.max(0, this.detailOffset + step);
      }
    } else if ((name === "return" || name === "enter") && item && !this.pending) {
      this.mode = "detail";
      this.detailOffset = 0;
      this.notice = "";
    } else if (name === "up" || name === "down" || name === "pageup" || name === "pagedown") {
      const step = { up: -1, down: 1, pageup: -10, pagedown: 10 }[name];
      this.selected = Math.min(Math.max(0, rows.length - 1), Math.max(0, this.selected + step));
    } else if (name === "backspace") {
      this.query = Array.from(this.query).slice(0, -1).join("");
      this.selected = 0;
    } else if (key.ctrl && name === "u") {
      this.query = "";
      this.selected = 0;
    } else if (text && !key.ctrl && !key.meta && !/[\u0000-\u001f\u007f-\u009f]/u.test(text)) {
      this.insertText(text);
      return false;
    }
    this.invalidate();
    return false;
  }

  private async install(item: MarketplaceListing) {
    const revision = ++this.revision;
    this.pending = "install";
    this.notice = "";
    this.invalidate();
    try {
      await this.port.install(item.id, item.version);
      if (revision !== this.revision) return;
      this.items = this.items.map(entry => entry.id === item.id ? { ...entry, installedVersion: item.version } : entry);
      this.mode = "detail";
      await this.refresh(`Installed ${marketplaceText(item.name)} ${marketplaceText(item.version)} locally.`);
    } catch (error) {
      if (revision !== this.revision) return;
      this.notice = message(error);
      this.mode = "detail";
    } finally {
      if (revision === this.revision) {
        this.pending = undefined;
        this.invalidate();
      }
    }
  }

  render(cols: number, rows: number, theme: ThemeName): string {
    const width = Math.max(1, cols);
    const height = Math.max(1, rows);
    const { palette } = themeFor(theme);
    const fit = (text: string) => truncateCols(text, width);
    const visible = this.filtered();
    const selected = visible[this.selected];
    const loading = this.pending === "load";
    const installing = this.pending === "install";
    const footer = installing ? "Installing…" : this.notice || (loading ? "Loading catalog…" :
      this.mode === "list" ? "Type to search · ↑↓ select · Enter details · Ctrl+R refresh · Esc close" :
      this.mode === "confirm" ? "y install · n cancel · Esc back" :
      selected && marketplaceInstallable(selected) ? "i install · Ctrl+R refresh · Esc back" : "Esc back");
    const marker = this.mode === "list" ? `Marketplace · ${visible.length}/${this.items.length}` : "Marketplace · Plug-in details";
    const lines: string[] = [paint(palette.accent, fit(marker)), fit("─".repeat(width))];
    if (this.mode === "list") {
      lines.push(fit(`Search: ${this.query || "All plug-ins"}`));
      const capacity = Math.max(0, height - lines.length - 1);
      const start = Math.max(0, Math.min(visible.length - capacity, this.selected - Math.floor(capacity / 2)));
      if (!visible.length) lines.push(loading ? "" : "No matching plug-ins.");
      for (const [offset, item] of visible.slice(start, start + capacity).entries()) {
        const active = start + offset === this.selected;
        const row = fit(`${active ? "›" : " "} ${marketplaceText(item.name)}  ${marketplaceText(item.version)} · ${marketplaceStatus(item)}`);
        lines.push(active ? paint(palette.accent, row) : row);
      }
    } else if (selected) {
      const installLine = `Install ${marketplaceText(selected.id)} @ ${marketplaceText(selected.version)} on this machine?`;
      if (this.mode === "confirm") {
        lines.push(...wrapPlainText(installLine, width));
      } else {
        const details = [
          `${marketplaceText(selected.name)} ${marketplaceText(selected.version)}`,
          `${marketplaceText(selected.id)} · ${marketplaceText(selected.publisher)}`,
          `${selected.kind} · ${marketplaceStatus(selected)}`,
          "",
          marketplaceText(selected.description),
          ...(selected.reason ? [marketplaceText(selected.reason)] : []),
          ...(selected.installedVersion && selected.installedVersion !== selected.version
            ? ["Changing installed versions is not supported yet."] : []),
        ];
        const detailLines = details.flatMap(line => line ? wrapPlainText(line, width) : [""]);
        const capacity = Math.max(0, height - lines.length - 1);
        this.detailOffset = Math.min(this.detailOffset, Math.max(0, detailLines.length - capacity));
        lines.push(...detailLines.slice(this.detailOffset, this.detailOffset + capacity));
      }
    } else {
      lines.push("This plug-in is no longer in the catalog.");
    }
    return [...lines.slice(0, Math.max(0, height - 1)), paint(palette.muted, fit(footer))].join("\n") + ANSI.reset;
  }
}
