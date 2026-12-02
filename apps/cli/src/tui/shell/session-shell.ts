import { isSessionRunning, type SessionProjection } from "@duya/client";
import type { EditorBuffer, StyledLine, StyledSpan, ThemeTokens } from "@duya/tui";
import { compactJson, themeFor, visibleWidth } from "../theme.js";
import { renderHeaderLines } from "../components/status.js";
import { renderTimelineLines } from "../components/timeline.js";
import type { TuiController } from "../controller.js";
import { legacyLines, shellColors } from "./legacy-lines.js";

const dark: ThemeTokens = { ...shellColors, accent: 6, warning: 3, muted: 244, "menu.selected": 236 };
const light: ThemeTokens = { ...shellColors, accent: 30, warning: 172, muted: 243, "menu.selected": 254 };

function button(text: string, id: string, data?: unknown): StyledSpan {
  return { text, style: { fg: "accent" }, hit: { id, data, cursor: "pointer" } };
}

function composer(editor: EditorBuffer, width: number, height: number, running: boolean): StyledLine[] {
  const prefix = width > 13 ? running ? "STEER > " : "DUYA  > " : width > 3 ? "> " : "";
  const rows = editor.rows(Math.max(1, width - prefix.length - 1));
  let cursorRow = rows.length - 1;
  while (rows[cursorRow].start > editor.cursor) cursorRow--;
  const start = Math.max(0, cursorRow - height + 1);
  return rows.slice(start, start + height).map((row, index) => {
    const active = index + start === cursorRow;
    const spans: StyledSpan[] = [{
      text: index + start === 0 ? prefix : " ".repeat(prefix.length),
      style: { fg: running ? "warning" : "accent", bold: true },
      hit: { id: "cursor", data: row.start, cursor: "text" },
    }];
    let hasCursor = false;
    for (const glyph of row.glyphs) {
      const cursor = active && glyph.index === editor.cursor;
      hasCursor ||= cursor;
      spans.push({
        text: glyph.text,
        style: cursor ? { inverse: true } : undefined,
        hit: { id: "cursor", data: glyph.index, cursor: "text" },
      });
    }
    spans.push({
      text: " ",
      style: active && !hasCursor ? { inverse: true } : undefined,
      hit: { id: "cursor", data: row.end, cursor: "text" },
    });
    return { spans, hit: { id: "cursor", data: row.end, cursor: "text" } };
  });
}

export class SessionShell {
  private actorId?: string;
  private committed = 0;
  private rawMode = false;
  private transcriptKey?: string;
  private transcript: StyledLine[] = [];

  constructor(private readonly controller: TuiController) {}

  get theme(): ThemeTokens {
    return this.controller.getUiState().theme === "light" ? light : dark;
  }

  renderPicker(height: number): StyledLine[] {
    const sessions = this.controller.getSessions();
    const active = this.controller.getActiveSession()?.actorId;
    const selected = this.controller.getUiState().selectedSessionIdx;
    const window = Math.max(1, height - 2);
    const start = Math.max(0, selected - window + 1);
    return [
      { spans: [{ text: "Sessions", style: { bold: true } }, { text: "  Esc Close  n New", style: { fg: "muted" } }] },
      ...sessions.slice(start, start + window).map((session, index): StyledLine => ({
        spans: [{
          text: `${index + start === selected ? "›" : " "} ${session.actorId === active ? "*" : " "} ${session.actorId.slice(0, 12)}  ${session.status}  cp:${session.cpSeq}  ${session.protocol ?? "raw"}  ${session.workspace ?? ""}`,
          style: { inverse: index + start === selected },
        }],
        hit: { id: "session", cursor: "pointer", data: session.actorId },
      })),
    ];
  }

  private renderEntries(snap: SessionProjection, from: number, width: number): StyledLine[] {
    if (from >= snap.entries.length) return [];
    const { theme, rawMode } = this.controller.getUiState();
    return legacyLines(renderTimelineLines({
      projection: { ...snap, entries: snap.entries.slice(from), ephemeralByCallId: {} },
      rawMode, cols: width, palette: themeFor(theme).palette,
    }));
  }

  private renderSlashMenu(width: number, height: number): StyledLine[] {
    const menu = this.controller.getSlashMenu();
    if (!menu || height <= 0) return [];
    if (!menu.items.length) return [{ spans: [{ text: "No matching commands", style: { fg: "muted" } }] }];
    const start = Math.max(0, menu.selected - height + 1);
    const labelWidth = Math.min(25, Math.floor(width / 2));
    return menu.items.slice(start, start + height).map((command, index) => {
      const selected = index + start === menu.selected;
      const label = `/${command.id}${command.argument ? " " + command.argument : ""}`;
      return {
        bg: selected ? "menu.selected" : undefined,
        spans: [
          { text: `${selected ? "›" : " "} ${label}`, style: { fg: "accent", bold: selected } },
          { text: " ".repeat(Math.max(2, labelWidth - visibleWidth(label))) + command.description, style: { fg: "muted" } },
        ],
        hit: { id: "slash", cursor: "pointer", data: command.id },
      };
    });
  }

  render(width: number, height: number, mouse: boolean, fullscreen: boolean): { lines: StyledLine[]; history: StyledLine[] } {
    const ui = this.controller.getUiState();
    const snap = this.controller.getActiveSession()?.store.getSnapshot();
    if (!snap) return { lines: [{ spans: [{ text: "Initializing Duya…" }] }], history: [] };

    const { palette } = themeFor(ui.theme);
    const history: StyledLine[] = [];
    const header = () => legacyLines(renderHeaderLines({
      projection: snap, sessions: this.controller.getSessions(), rawMode: ui.rawMode, theme: ui.theme, cols: width, palette,
    }));
    const switched = this.actorId !== snap.actorId;
    if (fullscreen) {
      const key = JSON.stringify([snap.actorId, snap.protocol, ui.rawMode, ui.theme, width]);
      if (key !== this.transcriptKey || snap.entries.length < this.committed) {
        this.transcriptKey = key;
        this.committed = 0;
        this.transcript = [];
      }
      for (const line of this.renderEntries(snap, this.committed, width)) this.transcript.push(line);
    } else {
      if (switched || this.rawMode !== ui.rawMode) {
        if (switched || ui.rawMode) this.committed = 0;
        history.push(...header());
      }
      for (const line of this.renderEntries(snap, this.committed, width)) history.push(line);
    }
    this.actorId = snap.actorId;
    this.rawMode = ui.rawMode;
    this.committed = snap.entries.length;

    const running = isSessionRunning(snap);
    const live = Object.keys(snap.ephemeralByCallId).length ? legacyLines(renderTimelineLines({
      projection: { ...snap, entries: [] }, rawMode: ui.rawMode, cols: width, palette,
    })) : [];
    const trap = snap.pendingTraps[0];
    const approvals: StyledLine[] = trap ? [
      { spans: [{ text: `${trap.resource}.${trap.action} ${compactJson(trap.prompt, Math.max(0, width - 20))}`, style: { fg: "warning" } }] },
      { spans: [button("[y] Allow", "allow", trap.trap_id), { text: "  " }, button("[n] Deny", "deny", trap.trap_id)] },
    ] : [];
    const top = fullscreen && height >= 5 ? header() : [];
    const divider = fullscreen && height >= 6 ? top.slice(1) : [];
    const available = height - top.length - divider.length - approvals.length - 1;
    const input = composer(this.controller.editor, width, Math.max(1, Math.min(5, available)), running);
    const menu = this.renderSlashMenu(width, Math.min(7, available - input.length));
    if (height === 1) return { lines: input, history };
    const status: StyledLine = { spans: [
      button(mouse ? "[Mouse: ON]" : "[Mouse: SELECT]", "mouse"),
      { text: "  " },
      ...(running ? [button("[Cancel]", "cancel"), { text: "  " }] : []),
      { text: menu.length ? "↑↓ Select  Enter Run  Tab Complete  Esc Close" :
        ui.notice ?? "/ Commands  Ctrl+S Sessions  Ctrl+O Settings  Ctrl+G Mouse", style: { fg: "muted" } },
    ] };
    const bodyHeight = Math.max(0, available - input.length - menu.length);
    const count = this.transcript.length + live.length;
    const scrollLimit = Math.max(0, count - bodyHeight);
    this.controller.setScrollLimit(scrollLimit);
    const end = count - Math.min(ui.scrollOffset, scrollLimit);
    const start = Math.max(0, end - bodyHeight);
    const transcriptEnd = this.transcript.length;
    const body = [
      ...this.transcript.slice(start, Math.min(end, transcriptEnd)),
      ...live.slice(Math.max(0, start - transcriptEnd), Math.max(0, end - transcriptEnd)),
    ];
    if (fullscreen && !count && bodyHeight) body.push({ spans: [{ text: "Type a message or / for commands", style: { fg: "muted" } }] });
    if (fullscreen) while (body.length < bodyHeight) body.push({ spans: [] });
    return { lines: [...top, ...body, ...approvals, ...menu, ...divider, ...input, status].slice(-height), history };
  }
}
