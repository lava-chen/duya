import { safeReviewText } from "../../auto-review.js";
import type { SessionProjection } from "@duya/plugin/session";
import type { EditorBuffer, StyledLine, StyledSpan, ThemeTokens } from "../../engine/index.js";
import { compactJson, themeFor, truncateCols, visibleWidth, type ThemeName } from "../../theme.js";
import { renderHeaderLines, renderSessionStatusLine } from "./components/status.js";
import { renderStyledTimeline, timelineBlocks } from "../../rendering/styled-timeline.js";
import { createBuiltinTuiRegistry } from "../../extensions/builtin/index.js";
import type { MarkdownService } from "../../extensions/types.js";
import type { LinkContext } from "../../links/target.js";
import { LineDocument, type DocumentBlock } from "../../rendering/document.js";
import type { TuiExtensionRegistry } from "../../runtime/registry.js";
import type { TuiController } from "./controller.js";
import { legacyLines, shellColors } from "../../rendering/legacy-lines.js";

const BASE_DARK: ThemeTokens = { ...shellColors, accent: 6, warning: 3, muted: 244, "menu.selected": 236 };
const BASE_LIGHT: ThemeTokens = { ...shellColors, accent: 30, warning: 172, muted: 243, "menu.selected": 254 };

function button(text: string, id: string, data?: unknown): StyledSpan {
  return { text, style: { fg: "accent" }, hit: { id, data, cursor: "pointer" } };
}

function composer(editor: EditorBuffer, width: number, height: number, running: boolean): StyledLine[] {
  const prefix = width > 13 ? running ? "STEER > " : "> " : width > 3 ? "> " : "";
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
  private transcript = new LineDocument();
  private transcriptBlocks: DocumentBlock[] = [];
  private live = new LineDocument();
  private liveProjection?: SessionProjection["ephemeralByCallId"];
  private liveTheme?: ThemeName;
  private liveRawMode?: boolean;
  private liveCwd?: string;
  private currentLinkContext: LinkContext = {};
  private idle?: ReturnType<typeof setTimeout>;
  private markdownDirty = false;
  private readonly registry: TuiExtensionRegistry;
  private readonly markdown: MarkdownService;

  constructor(
    private readonly controller: TuiController,
    private readonly invalidate: () => void = () => {},
    private readonly linkContext: LinkContext = {},
    registry?: TuiExtensionRegistry,
    markdownBinding?: string,
  ) {
    this.currentLinkContext = linkContext;
    this.registry = registry ?? createBuiltinTuiRegistry();
    this.markdown = this.registry.resolveMarkdownService({
      bindingId: markdownBinding,
      onInvalidate: () => {
        this.markdownDirty = true;
        this.invalidate();
      },
    });
  }

  dispose(): void {
    clearTimeout(this.idle);
    this.markdown.dispose?.();
    this.markdown.clearStreams?.();
  }

  private scheduleReflow(): void {
    if (this.idle || (!this.transcript.pendingReflow && !this.live.pendingReflow)) return;
    this.idle = setTimeout(() => {
      this.idle = undefined;
      const more = this.transcript.reflowIdle() || this.live.reflowIdle();
      this.invalidate();
      if (more) this.scheduleReflow();
    }, 32);
  }

  get theme(): ThemeTokens {
    const isLight = this.controller.getUiState().theme === "light";
    return {
      ...(isLight ? BASE_LIGHT : BASE_DARK),
      ...(this.markdown.themeTokens?.(isLight) ?? {}),
    };
  }

  renderPicker(height: number): StyledLine[] {
    const { sessions, tabs, current } = this.controller.getSessionOverview();
    const active = this.controller.getActiveSession()?.actorId;
    const selected = this.controller.getUiState().selectedSessionIdx;
    const window = Math.max(1, height - 4);
    const start = Math.max(0, selected - window + 1);
    return [
      { spans: [{ text: "Sessions", style: { bold: true } }, { text: "  ←→ Harness  ↑↓ Session  Enter Open  n New  Esc Back", style: { fg: "muted" } }] },
      ...(tabs.length > 1 ? [{ spans: tabs.map(name => ({
        text: ` ${name ?? "All"} `,
        style: { inverse: name === current },
        hit: { id: "harness-filter", data: name ?? undefined, cursor: "pointer" as const },
      })) }] : []),
      ...(sessions.length === 0 ? [{ spans: [{ text: "No sessions for this Harness. Press n to start one.", style: { fg: "muted" as const } }] }] : []),
      ...sessions.slice(start, start + window).map((session, index): StyledLine => ({
        spans: [{
          text: `${index + start === selected ? "›" : " "} ${session.actorId === active ? "*" : " "} ${session.title ?? session.actorId.slice(0, 12)}  ${session.status}  cp:${session.cpSeq}  ${session.protocol ?? "raw"}  ${session.workspace ?? ""}`,
          style: { inverse: index + start === selected },
        }],
        hit: { id: "session", cursor: "pointer", data: session.actorId },
      })),
    ];
  }

  private renderEntries(snap: SessionProjection, from: number, width: number): StyledLine[] {
    if (from >= snap.entries.length) return [];
    const { theme, rawMode } = this.controller.getUiState();
    return renderStyledTimeline({ ...snap, ephemeralByCallId: {} }, theme, rawMode, this.markdown, width, from, this.currentLinkContext, this.registry);
  }

  private renderSlashMenu(width: number, height: number): StyledLine[] {
    const menu = this.controller.getSlashMenu();
    if (!menu || height <= 0) return [];
    if (!menu.items.length) return [{ spans: [{ text: "No choices here", style: { fg: "muted" } }] }];
    const start = Math.max(0, menu.selected - height + 1);
    const labelWidth = Math.min(29, Math.floor(width / 2));
    return [
      ...(menu.path.length ? [{ spans: [{ text: menu.path.join("  ›  "), style: { fg: "muted" } }] }] : []),
      ...menu.items.slice(start, start + height - Number(menu.path.length > 0)).map((command, index): StyledLine => {
        const selected = index + start === menu.selected;
        const label = command.mention ? `@${command.mention.label}` : `/${command.id}${command.argument ? " " + command.argument : ""}${command.children ? "  ›" : ""}`;
        return {
          bg: selected ? "menu.selected" : undefined,
          spans: [
            { text: `${selected ? "›" : " "} ${label}`, style: { fg: "accent", bold: selected } },
            { text: " ".repeat(Math.max(2, labelWidth - visibleWidth(label))) + command.description, style: { fg: "muted" } },
          ],
          hit: { id: "slash", cursor: "pointer", data: command.id },
        };
      })];
  }

  render(width: number, height: number, mouse: boolean, fullscreen: boolean): { lines: StyledLine[]; history: StyledLine[] } {
    const ui = this.controller.getUiState();
    if (ui.view === "auto-review") {
      const review = this.controller.getAutoReviewScreen();
      if (review) {
        const title = review.result ? `Auto review · ${review.result.id} · ${review.result.baseHead.slice(0, 12)}` : "Auto workspaces";
        const hint = review.pending ? "Apply this exact patch to the source worktree? y Approve · n Deny"
          : review.result ? "↑↓ Scroll · a Request approval · p Export patch · Esc Back"
          : "Use /auto review <id> from the input · ↑↓ Scroll · Esc Back";
        const label = (text: string, bold = false): StyledLine => ({ spans: [{ text: truncateCols(safeReviewText(text), width), style: { bold } }] });
        const lines = [label(title, true), label(hint, true)];
        if (review.result) lines.push(label(review.result.repository));
        if (ui.notice) lines.push(label(ui.notice));
        const visible = Math.max(0, height - lines.length);
        for (const line of review.lines.slice(review.offset, review.offset + visible)) {
          lines.push({ spans: [{ text: truncateCols(line, width), style: line.startsWith("+") ? { fg: "success" } : line.startsWith("-") ? { fg: "error" } : undefined }] });
        }
        return { lines, history: [] };
      }
    }
    const activeSession = this.controller.getActiveSession();
    const snap = activeSession?.store.getSnapshot();
    if (!snap || !activeSession) return { lines: [{ spans: [{ text: ui.notice ?? "Initializing Duya…" }] }], history: [] };

    const workspace = this.controller.getSessions().find((session) => session.actorId === snap.actorId)?.workspace;
    this.currentLinkContext = { ...this.linkContext, cwd: workspace ?? this.linkContext.cwd };
    const { palette } = themeFor(ui.theme);
    const history: StyledLine[] = [];
    // The agent declares what "running" means; the shell only renders it.
    const running = activeSession.store.activity?.() === "running";
    const header = () => legacyLines(renderHeaderLines({
      projection: snap, running, sessions: this.controller.getSessions(), rawMode: ui.rawMode, theme: ui.theme, cols: width, palette,
    }));
    const switched = this.actorId !== snap.actorId;
    if (switched) this.markdown.clearStreams?.();
    this.markdown.retainStreams?.(new Set(Object.values(snap.ephemeralByCallId).filter((eph) => eph.kind === "model").map((eph) => eph.callId)));
    const key = JSON.stringify([snap.actorId, snap.protocol, ui.rawMode, ui.theme, this.currentLinkContext.cwd]);
    this.transcript.resize(width);
    this.live.resize(width);
    if (fullscreen) {
      if (key !== this.transcriptKey || snap.entries.length < this.committed || this.markdownDirty) {
        this.transcriptKey = key;
        this.committed = 0;
        this.transcriptBlocks = [];
        this.transcript.setBlocks([]);
      }
      if (snap.entries.length > this.committed) {
        this.transcriptBlocks.push(...timelineBlocks({ ...snap, ephemeralByCallId: {} }, ui.theme, ui.rawMode, this.markdown, this.committed, this.currentLinkContext, this.registry, width));
        this.transcript.setBlocks(this.transcriptBlocks);
      }
    } else {
      if (switched || this.rawMode !== ui.rawMode) {
        if (switched || ui.rawMode) this.committed = 0;
        history.push(...header());
      }
      history.push(...this.renderEntries(snap, this.committed, width));
    }
    this.actorId = snap.actorId;
    this.rawMode = ui.rawMode;
    this.committed = snap.entries.length;

    // Projection reducers replace this map on every delta. Identity avoids
    // serializing the complete model text and raw chunk history on each frame.
    if (switched || snap.ephemeralByCallId !== this.liveProjection || ui.theme !== this.liveTheme || ui.rawMode !== this.liveRawMode || this.liveCwd !== this.currentLinkContext.cwd || this.markdownDirty) {
      this.live.setBlocks(timelineBlocks({ ...snap, entries: [] }, ui.theme, ui.rawMode, this.markdown, 0, this.currentLinkContext, this.registry, width));
      this.liveProjection = snap.ephemeralByCallId;
      this.liveTheme = ui.theme;
      this.liveRawMode = ui.rawMode;
      this.liveCwd = this.currentLinkContext.cwd;
    }
    this.markdownDirty = false;
    this.scheduleReflow();
    const { aboveWidgets, belowWidgets } = this.renderWidgets(snap, ui.theme, ui.rawMode, width, palette);
    const interactionLines = (activeSession.store.pendingInteractions?.() ?? []).flatMap(request =>
      this.registry.resolveInteractionLines(request, snap.protocol, snap.traits, width, palette));
    const trap = snap.pendingTraps[0];
    const approvals: StyledLine[] = trap ? [
      { spans: [{ text: `${trap.resource}.${trap.action} ${compactJson(trap.prompt, Math.max(0, width - 20))}`, style: { fg: "warning" } }] },
      { spans: [button("[y] Allow", "allow", trap.trap_id), { text: "  " }, button("[n] Deny", "deny", trap.trap_id)] },
    ] : [];
    const top = fullscreen && height >= 5 ? header() : [];
    const divider = fullscreen && height >= 6 ? top.slice(1) : [];
    const available = height - top.length - divider.length - approvals.length - interactionLines.length - aboveWidgets.length - belowWidgets.length - 1;
    const input = composer(this.controller.editor, width, Math.max(1, Math.min(5, available)), running);
    const menu = this.renderSlashMenu(width, Math.min(7, available - input.length));
    const slashMenu = this.controller.getSlashMenu();
    if (height === 1) return { lines: input, history };
    const statusParts = Object.entries(snap.statusesByKey ?? {}).map(([k, v]) => `${k}: ${v}`);
    const status = renderSessionStatusLine({
      cols: width, running, context: snap.requestContext, model: ui.activeModel,
      // Effort is agent semantics, so it comes from the agent's own capability.
      effort: this.controller.getSessionValue("reasoning-effort") ?? "default",
      notice: ui.notice ?? (statusParts.join("  ") || null),
      menuHint: menu.length ? `↑↓ Select  Enter Open  Esc ${slashMenu?.path.length ? "Back" : "Close"}` : undefined,
    });
    const bodyHeight = Math.max(0, available - input.length - menu.length);
    const count = (fullscreen ? this.transcript.lineCount : 0) + this.live.lineCount;
    const scrollLimit = Math.max(0, count - bodyHeight);
    this.controller.setScrollLimit(scrollLimit);
    const offset = Math.min(ui.scrollOffset, scrollLimit);
    const liveVisible = this.live.getLinesFromEnd(offset, bodyHeight);
    const historyOffset = Math.max(0, offset - this.live.lineCount);
    const body = fullscreen ? [
      ...this.transcript.getLinesFromEnd(historyOffset, bodyHeight - liveVisible.length), ...liveVisible,
    ] : liveVisible;
    if (fullscreen && !count && bodyHeight) body.push({ spans: [{ text: "Type a message or / for commands", style: { fg: "muted" } }] });
    if (fullscreen) while (body.length < bodyHeight) body.push({ spans: [] });
    const lines = [...top, ...body, ...aboveWidgets, ...interactionLines, ...approvals, ...menu, ...divider, ...input, ...belowWidgets, ...[status]].slice(-height);
    return { lines, history };
  }

  private renderWidgets(
    snap: SessionProjection,
    theme: ThemeName,
    rawMode: boolean,
    width: number,
    palette: ReturnType<typeof themeFor>["palette"],
  ): { aboveWidgets: StyledLine[]; belowWidgets: StyledLine[] } {
    const entries = Object.entries(snap.widgetsByKey ?? {});
    if (entries.length === 0) return { aboveWidgets: [], belowWidgets: [] };
    const ctx = this.registry.createContext({
      cols: width,
      theme,
      palette: { ...palette, ...this.registry.getThemeOverrides() },
      rawMode,
      markdown: this.markdown,
      linkContext: this.currentLinkContext,
      protocol: snap.protocol,
      traits: snap.traits,
    });
    const aboveWidgets: StyledLine[] = [];
    const belowWidgets: StyledLine[] = [];
    for (const [key, payload] of entries) {
      const blocks = this.registry.resolveWidgetBlocks(key, payload, ctx);
      const rendered = blocks.flatMap((b) => b.render(width));
      if (payload.placement === "belowEditor") belowWidgets.push(...rendered);
      else aboveWidgets.push(...rendered);
    }
    return { aboveWidgets, belowWidgets };
  }
}
