import { isSharedProtocolCommand, sharedProtocolCommands } from "./composer/slash-commands.js";
import { extractActorProtocol, extractActorTraits } from "@duya/client";
import {
  EditorBuffer,
  type Hit,
  type KeyEvent,
  type StyledLine,
  type StyledSpan,
  type ThemeTokens,
} from "../../engine/index.js";
import type {
  ChildPeekRequest,
  MarkdownService,
  TuiConnectionState,
  TuiProtocolAttachContext,
  TuiProtocolCommandContext,
  TuiProtocolExtension,
  TuiProtocolHostClient,
  TuiProtocolRenderLayout,
  TuiProtocolSession,
  TuiProtocolSlashCommand,
} from "../../extensions/types.js";
import type { TuiExtensionRegistry } from "../../runtime/registry.js";
import { shellColors } from "../../rendering/legacy-lines.js";
import { themeFor, truncateCols, visibleWidth, wrapPlainText, type ThemeName } from "../../theme.js";

const BASE_DARK: ThemeTokens = { ...shellColors, accent: 6, warning: 3, muted: 244, "menu.selected": 236 };
const BASE_LIGHT: ThemeTokens = { ...shellColors, accent: 30, warning: 172, muted: 243, "menu.selected": 254 };

const WIDE_MIN_COLS = 110;

function clampLine(line: StyledLine, width: number): StyledLine {
  const spans: StyledSpan[] = [];
  let used = 0;
  for (const span of line.spans) {
    if (used >= width) break;
    const clipped = truncateCols(span.text, width - used);
    const w = visibleWidth(clipped);
    if (w > 0) {
      spans.push({ ...span, text: clipped });
      used += w;
    }
  }
  if (used < width) spans.push({ text: " ".repeat(width - used) });
  return { ...line, spans };
}

function joinColumns(
  left: readonly StyledLine[],
  right: readonly StyledLine[],
  leftWidth: number,
  rightWidth: number,
  height: number,
): StyledLine[] {
  const out: StyledLine[] = [];
  const blankLeft: StyledLine = { spans: [{ text: " ".repeat(leftWidth) }] };
  const blankRight: StyledLine = { spans: [{ text: " ".repeat(rightWidth) }] };
  for (let i = 0; i < height; i++) {
    const l = clampLine(left[i] ?? blankLeft, leftWidth);
    const r = clampLine(right[i] ?? blankRight, rightWidth);
    out.push({
      spans: [
        ...l.spans,
        { text: "│", style: { fg: "muted" } },
        ...r.spans,
      ],
    });
  }
  return out;
}

function renderComposerLines(
  editor: EditorBuffer,
  width: number,
  height: number,
  disabled: boolean,
): StyledLine[] {
  const prefix = disabled ? "[read-only] " : width > 5 ? "> " : "";
  const rows = editor.rows(Math.max(1, width - prefix.length - 1));
  let cursorRow = rows.length - 1;
  while (cursorRow > 0 && rows[cursorRow]!.start > editor.cursor) cursorRow--;
  const start = Math.max(0, cursorRow - height + 1);
  return rows.slice(start, start + height).map((row, idx) => {
    const active = !disabled && idx + start === cursorRow;
    const spans: StyledSpan[] = [
      {
        text: idx + start === 0 ? prefix : " ".repeat(prefix.length),
        style: { fg: disabled ? "muted" : "accent", bold: true },
        hit: { id: "cursor", data: row.start, cursor: "text" },
      },
    ];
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

interface ActiveChildPeek {
  readonly request: ChildPeekRequest;
  readonly extension: TuiProtocolExtension<unknown>;
  readonly session: TuiProtocolSession<unknown>;
  readonly unsub: () => void;
}

export interface ProtocolShellHostOptions {
  readonly actorId: string;
  readonly protocol: string | null;
  readonly traits: ReadonlyArray<string>;
  readonly extension: TuiProtocolExtension<unknown>;
  readonly host: TuiProtocolHostClient;
  readonly registry: TuiExtensionRegistry;
  readonly markdown: MarkdownService;
  readonly cwd: string;
  readonly home: string;
  readonly capabilities: TuiProtocolAttachContext["capabilities"];
  readonly theme: ThemeName;
  readonly onInvalidate: () => void;
  readonly onExit: () => void;
  readonly onHostCommand?: (input: string) => Promise<void>;
  readonly onOpenSessions?: () => Promise<void> | void;
  readonly onOpenSettings?: () => void;
}

/**
 * Protocol-agnostic host binding a `TuiProtocolExtension` to the TUI engine,
 * managing responsive side panels, 50/50 Split View read-only Child Peek,
 * slash command menu, never-blocked composer, and seamless crash reconnect.
 */
export class ProtocolShellHost {
  readonly editor = new EditorBuffer();
  private session: TuiProtocolSession<unknown> | null = null;
  private unsubSession?: () => void;
  private unsubConn?: () => void;
  private childPeek: ActiveChildPeek | null = null;
  private childPeekFocused = false;
  private connectionState: TuiConnectionState = "connected";
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private reconnectAttempt = 0;
  private disposed = false;
  private themeName: ThemeName;
  private rawMode = false;
  private notice: string | null = null;
  private lastWidth = 120;
  private lastHeight = 30;
  private slashIdx = 0;
  private slashDismissed = false;
  private listeners = new Set<() => void>();

  constructor(private readonly options: ProtocolShellHostOptions) {
    this.themeName = options.theme;
  }

  get theme(): ThemeTokens {
    const isLight = this.themeName === "light";
    return {
      ...(isLight ? BASE_LIGHT : BASE_DARK),
      ...(this.options.markdown.themeTokens?.(isLight) ?? {}),
    };
  }

  get actorId(): string {
    return this.options.actorId;
  }

  get protocol(): string | null {
    return this.options.protocol;
  }

  get activeChildPeek(): ChildPeekRequest | null {
    return this.childPeek?.request ?? null;
  }

  get currentThemeName(): ThemeName {
    return this.themeName;
  }

  get isRawMode(): boolean {
    return this.rawMode;
  }

  setTheme(theme: ThemeName): void {
    this.themeName = theme;
    this.notify();
  }

  setAppearance(theme: ThemeName, rawMode: boolean): void {
    if (this.themeName === theme && this.rawMode === rawMode) return;
    this.themeName = theme;
    this.rawMode = rawMode;
    this.notify();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const l of this.listeners) l();
    this.options.onInvalidate();
  }

  showNotice(message: string): void {
    this.notice = message;
    this.notify();
  }

  prefillComposer(text: string): void {
    this.editor.text = text;
    this.editor.cursor = text.length;
    this.slashDismissed = false;
    this.slashIdx = 0;
    this.childPeekFocused = false;
    this.notify();
  }

  async init(): Promise<void> {
    this.unsubConn = this.options.host.onConnectionStateChange?.((connState) => {
      if (this.disposed) return;
      this.connectionState = connState;
      if (connState === "reconnecting") {
        this.scheduleReconnect();
      } else if (connState === "connected") {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = undefined;
        this.reconnectAttempt = 0;
      }
      this.notify();
    });

    const attachCtx: TuiProtocolAttachContext<unknown> = {
      actorId: this.options.actorId,
      protocol: this.options.protocol,
      traits: this.options.traits,
      readonlyMode: false,
      host: this.options.host,
      cwd: this.options.cwd,
      home: this.options.home,
      capabilities: this.options.capabilities,
      openChildPeek: (req) => this.openChildPeek(req),
      closeChildPeek: () => this.closeChildPeek(),
      prefillComposer: (text) => this.prefillComposer(text),
      invalidate: () => this.notify(),
      showNotice: (msg) => this.showNotice(msg),
      exit: () => this.options.onExit(),
    };

    this.session = await this.options.extension.attach(attachCtx);
    this.unsubSession = this.session.subscribe(() => this.notify());
    this.notify();
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer || !this.options.host.reconnect) return;
    const delayMs = Math.min(5000, 300 * Math.pow(1.6, this.reconnectAttempt));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.disposed) return;
      void this.performReconnect();
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  async performReconnect(): Promise<void> {
    if (this.disposed || !this.options.host.reconnect) return;
    try {
      await this.options.host.reconnect();
      this.connectionState = "connected";
      this.reconnectAttempt = 0;
      await this.session?.onReconnect?.();
      await this.childPeek?.session.onReconnect?.();
      this.notify();
    } catch {
      this.connectionState = "reconnecting";
      this.scheduleReconnect();
      this.notify();
    }
  }

  async openChildPeek(request: ChildPeekRequest): Promise<void> {
    await this.disposeChildPeekOnly();
    let childProtocol: string | null = null;
    let childTraits: string[] = [];
    try {
      const { actor } = await this.options.host.getActor(request.actorId);
      childProtocol = extractActorProtocol(actor);
      childTraits = extractActorTraits(actor);
    } catch {
      // Fall back to generic read-only event timeline if child actor metadata is unavailable
    }

    const childExt = this.options.registry.resolveProtocolExtension(childProtocol, childTraits);
    if (!childExt) {
      this.showNotice(`No protocol extension available for child ${request.actorId}`);
      return;
    }

    const childAttachCtx: TuiProtocolAttachContext<unknown> = {
      actorId: request.actorId,
      protocol: childProtocol,
      traits: childTraits,
      readonlyMode: true,
      host: this.options.host,
      cwd: this.options.cwd,
      home: this.options.home,
      capabilities: this.options.capabilities,
      openChildPeek: async () => {},
      closeChildPeek: () => this.closeChildPeek(),
      prefillComposer: (text) => this.prefillComposer(text),
      invalidate: () => this.notify(),
      showNotice: (msg) => this.showNotice(msg),
      exit: () => this.options.onExit(),
    };

    const childSession = await childExt.attach(childAttachCtx);
    const unsub = childSession.subscribe(() => this.notify());
    this.childPeek = {
      request,
      extension: childExt,
      session: childSession,
      unsub,
    };
    this.childPeekFocused = true;
    this.notify();
  }

  private async disposeChildPeekOnly(): Promise<void> {
    if (!this.childPeek) return;
    const prev = this.childPeek;
    this.childPeek = null;
    this.childPeekFocused = false;
    prev.unsub();
    await prev.session.dispose();
  }

  closeChildPeek(): void {
    if (!this.childPeek) return;
    void this.disposeChildPeekOnly().then(() => {
      this.notify();
    });
  }

  private buildCommandContext(): TuiProtocolCommandContext<unknown> {
    return {
      actorId: this.options.actorId,
      readonlyMode: false,
      composerEmpty: this.editor.text.length === 0,
      width: this.lastWidth,
      height: this.lastHeight,
      getState: () => this.session?.getState(),
      setState: (updater) => {
        if (this.session?.setState) {
          this.session.setState(updater);
        }
      },
      openChildPeek: (req) => this.openChildPeek(req),
      closeChildPeek: () => this.closeChildPeek(),
      prefillComposer: (text) => this.prefillComposer(text),
      showNotice: (msg) => this.showNotice(msg),
      invalidate: () => this.notify(),
      exit: () => this.options.onExit(),
    };
  }

  private getMatchedSlashCommands(): TuiProtocolSlashCommand[] {
    if (this.slashDismissed || !this.editor.text.startsWith("/")) return [];
    const text = this.editor.text;
    if (/[^a-z-]/.test(text.slice(1))) return [];
    const prefix = text.slice(1);
    const builtIn: TuiProtocolSlashCommand[] = [
      { id: "sessions", description: "Browse and switch sessions" },
      { id: "settings", description: "Open settings and keybindings" },
      { id: "theme", argument: "[dark|light]", description: "Toggle terminal palette" },
      { id: "raw", argument: "[on|off]", description: "Toggle raw event mode" },
      { id: "quit", aliases: ["exit"], description: "Exit Duya" },
    ];
    const all = [
      ...(this.options.onHostCommand ? sharedProtocolCommands : []),
      ...builtIn,
      ...(this.options.extension.slashCommands ?? []),
    ];
    const unique = new Map<string, TuiProtocolSlashCommand>();
    for (const cmd of all) {
      if (!unique.has(cmd.id)) unique.set(cmd.id, cmd);
    }
    return [...unique.values()].filter(
      (c) =>
        c.id.startsWith(prefix) ||
        (c.aliases?.some((a) => a.startsWith(prefix)) ?? false),
    );
  }

  handlesKey(event: KeyEvent): boolean {
    return this.session?.handlesKey?.(event) ?? false;
  }

  insertText(text: string): void {
    this.childPeekFocused = false;
    this.slashDismissed = false;
    this.slashIdx = 0;
    this.editor.insert(text);
    this.notify();
  }

  moveCursor(offset: number): void {
    this.childPeekFocused = false;
    this.editor.cursor = Math.max(0, Math.min(this.editor.text.length, offset));
    this.notify();
  }

  async handleWheel(direction: "up" | "down"): Promise<void> {
    if (this.childPeek && this.childPeekFocused) {
      this.childPeek.session.onWheel?.(direction);
      return;
    }
    this.session?.onWheel?.(direction);
  }

  async handleClick(hit: Hit): Promise<void> {
    const { id, data } = hit.meta;
    if (id === "cursor" && typeof data === "number") {
      this.moveCursor(data);
      return;
    }
    if (id === "coord-tab" && (data === "tasks" || data === "outputs" || data === "memory")) {
      await this.options.extension.handleInput?.(
        this.session?.getState(),
        `/${data}`,
        this.buildCommandContext(),
      );
      return;
    }
    if (id === "coord-task" && typeof data === "string") {
      this.session?.setState?.((prev: unknown) => {
        if (prev && typeof prev === "object") {
          return { ...prev, selectedTaskId: data };
        }
        return prev;
      });
      return;
    }
    if (id === "slash" && typeof data === "string") {
      this.editor.text = `/${data}`;
      this.editor.cursor = this.editor.text.length;
      await this.submitComposer();
    }
  }

  private async submitComposer(): Promise<void> {
    const raw = this.editor.text;
    const trimmed = raw.trim();
    if (!trimmed) return;
    this.editor.text = "";
    this.editor.cursor = 0;
    this.slashDismissed = false;
    this.slashIdx = 0;
    this.notice = null;

    if (this.options.onHostCommand && isSharedProtocolCommand(trimmed)) {
      await this.options.onHostCommand(trimmed);
      this.notify();
      return;
    }
    if (trimmed === "/quit" || trimmed === "/exit") {
      this.options.onExit();
      return;
    }
    if (trimmed === "/sessions" && this.options.onOpenSessions) {
      await this.options.onOpenSessions();
      return;
    }
    if (trimmed === "/settings" && this.options.onOpenSettings) {
      this.options.onOpenSettings();
      return;
    }
    if (trimmed === "/raw" || trimmed.startsWith("/raw ")) {
      const arg = trimmed.slice("/raw".length).trim();
      this.rawMode = arg === "on" ? true : arg === "off" ? false : !this.rawMode;
      this.notify();
      return;
    }
    if (trimmed === "/theme" || trimmed.startsWith("/theme ")) {
      const arg = trimmed.slice("/theme".length).trim().toLowerCase();
      this.themeName = arg === "dark" || arg === "light" ? arg : this.themeName === "dark" ? "light" : "dark";
      this.showNotice(`Theme: ${this.themeName}`);
      return;
    }

    if (this.session && this.options.extension.handleInput) {
      const handled = await this.options.extension.handleInput(
        this.session.getState(),
        trimmed,
        this.buildCommandContext(),
      );
      if (handled) {
        this.notify();
        return;
      }
    }
    this.showNotice(`Unknown command: ${trimmed.split(/\s+/)[0]}`);
  }

  async handleKey(key: KeyEvent): Promise<void> {
    if (key.ctrl && key.name === "c") {
      this.options.onExit();
      return;
    }
    if (key.ctrl && key.name === "s" && this.options.onOpenSessions) {
      await this.options.onOpenSessions();
      return;
    }
    if (key.ctrl && key.name === "o" && this.options.onOpenSettings) {
      this.options.onOpenSettings();
      return;
    }
    if (key.ctrl && key.name === "t") {
      this.themeName = this.themeName === "dark" ? "light" : "dark";
      this.showNotice(`Theme: ${this.themeName}`);
      return;
    }
    if (key.ctrl && key.name === "r") {
      this.rawMode = !this.rawMode;
      this.notify();
      return;
    }

    // Handle active Child Peek focus first
    if (this.childPeek) {
      if (key.name === "escape") {
        await this.options.extension.handleKey?.(
          this.session?.getState(),
          key,
          this.buildCommandContext(),
        );
        this.closeChildPeek();
        return;
      }
      if (this.childPeekFocused && key.sequence === "i" && !key.ctrl && !key.meta) {
        const taskId = this.childPeek.request.taskId;
        this.closeChildPeek();
        await this.options.extension.handleKey?.(
          this.session?.getState(),
          key,
          this.buildCommandContext(),
        );
        if (taskId) this.prefillComposer(`@${taskId} `);
        return;
      }
      if (this.childPeekFocused) {
        if (key.name === "tab" && !key.ctrl && !key.meta) {
          this.childPeekFocused = false;
          this.notify();
          return;
        }
        const peekHandled = await this.childPeek.extension.handleKey?.(
          this.childPeek.session.getState(),
          key,
          {
            actorId: this.childPeek.request.actorId,
            readonlyMode: true,
            composerEmpty: true,
            width: this.lastWidth,
            height: this.lastHeight,
            getState: () => this.childPeek?.session.getState(),
            setState: (updater) => this.childPeek?.session.setState?.(updater),
            openChildPeek: async () => {},
            closeChildPeek: () => this.closeChildPeek(),
            prefillComposer: (t) => this.prefillComposer(t),
            showNotice: (m) => this.showNotice(m),
            invalidate: () => this.notify(),
            exit: () => this.options.onExit(),
          },
        );
        if (peekHandled) {
          this.notify();
          return;
        }
      }
    }

    if (!this.childPeek && key.name === "left" && !key.ctrl && !key.meta && !key.shift &&
        this.editor.text.length === 0 && this.options.onOpenSessions) {
      await this.options.onOpenSessions();
      return;
    }

    // Slash menu navigation
    const slashItems = this.getMatchedSlashCommands();
    if (slashItems.length > 0) {
      if (key.name === "escape") {
        this.slashDismissed = true;
        this.notify();
        return;
      }
      if (key.name === "up" || key.name === "down") {
        const step = key.name === "up" ? -1 : 1;
        this.slashIdx = (this.slashIdx + step + slashItems.length) % slashItems.length;
        this.notify();
        return;
      }
      if (key.name === "tab") {
        const picked = slashItems[this.slashIdx];
        if (picked) {
          this.editor.text = picked.argument ? `/${picked.id} ` : `/${picked.id}`;
          this.editor.cursor = this.editor.text.length;
          this.slashDismissed = true;
          this.notify();
        }
        return;
      }
      if ((key.name === "return" || key.name === "enter") && !key.shift && !key.meta) {
        const picked = slashItems[this.slashIdx];
        if (picked) {
          this.editor.text = `/${picked.id}`;
          await this.submitComposer();
          return;
        }
      }
    }

    if (this.session && this.options.extension.handleKey) {
      const handled = await this.options.extension.handleKey(
        this.session.getState(),
        key,
        this.buildCommandContext(),
      );
      if (handled) {
        this.notify();
        return;
      }
    }

    // Standard composer input handling (never blocked!)
    if (key.name === "return" || key.name === "enter") {
      if (key.shift || key.meta) {
        this.insertText("\n");
        return;
      }
      await this.submitComposer();
      return;
    }
    if (key.name === "backspace" || key.name === "delete") {
      this.editor.remove(key.name === "backspace" ? -1 : 1);
      this.slashDismissed = false;
      this.slashIdx = 0;
      this.notify();
      return;
    }
    if (key.name === "left" || key.name === "right") {
      this.editor.move(key.name === "left" ? -1 : 1);
      this.notify();
      return;
    }
    if (key.name === "home" || (key.ctrl && key.name === "a")) {
      this.moveCursor(this.editor.text.slice(0, this.editor.cursor).lastIndexOf("\n") + 1);
      return;
    }
    if (key.name === "end" || (key.ctrl && key.name === "e")) {
      const end = this.editor.text.indexOf("\n", this.editor.cursor);
      this.moveCursor(end < 0 ? this.editor.text.length : end);
      return;
    }
    if (key.sequence && !key.ctrl && !key.meta && key.sequence >= " " && key.sequence !== "\x7f") {
      this.insertText(key.sequence);
    }
  }

  render(width: number, height: number, mouse: boolean): { lines: StyledLine[]; history: StyledLine[] } {
    this.lastWidth = Math.max(40, width);
    this.lastHeight = Math.max(10, height);
    const { palette } = themeFor(this.themeName);
    const themeTokens = this.theme;
    const state = this.session?.getState();

    const makeLayout = (w: number, h: number, readonlyMode: boolean): TuiProtocolRenderLayout => ({
      width: w,
      height: h,
      readonlyMode,
      theme: this.themeName,
      themeTokens,
      palette,
      markdown: this.options.markdown,
      linkContext: { cwd: this.options.cwd, home: this.options.home, hyperlinks: this.options.capabilities.hyperlinks },
      rawMode: this.rawMode,
      mouse,
      composerText: this.editor.text,
      composerCursor: this.editor.cursor,
      scrollOffset: 0,
      notice: this.notice,
      activeChildPeek: this.activeChildPeek,
      connectionState: this.connectionState,
    });

    if (!this.session || state === undefined) {
      return {
        lines: [{ spans: [{ text: "Connecting to protocol session…", style: { fg: "muted" } }] }],
        history: [],
      };
    }

    const headerLines = this.options.extension.renderHeader(
      state,
      makeLayout(this.lastWidth, this.lastHeight, false),
    );
    const noticeLine: StyledLine[] = this.notice
      ? [{ spans: [{ text: truncateCols(this.notice, this.lastWidth), style: { fg: "warning" } }] }]
      : [];
    const remainingHeight = Math.max(4, this.lastHeight - headerLines.length - noticeLine.length);

    // 1. Active Split View / Full-width Read-Only Child Peek
    if (this.childPeek) {
      const peekReq = this.childPeek.request;
      const peekPanelWidth =
        this.lastWidth >= WIDE_MIN_COLS
          ? this.lastWidth - Math.floor((this.lastWidth - 1) / 2) - 1
          : this.lastWidth;
      const breadcrumbText = `Split Peek › ${peekReq.taskId ?? peekReq.actorId.slice(0, 12)} (${peekReq.workerTemplate ?? "worker"} · Read-Only) · [i] 传话主控台 · [Esc] 关闭`;
      const peekHeader: StyledLine[] = [
        ...wrapPlainText(breadcrumbText, Math.max(20, peekPanelWidth)).map((line) => ({
          spans: [{ text: line, style: { fg: "accent", bold: true } }],
        })),
        {
          spans: [
            {
              text: "─".repeat(peekPanelWidth),
              style: { fg: "muted" },
            },
          ],
        },
      ];

      if (this.lastWidth >= WIDE_MIN_COLS) {
        const leftWidth = Math.floor((this.lastWidth - 1) / 2);
        const rightWidth = this.lastWidth - leftWidth - 1;
        const pillLines = this.options.extension.renderActionPill?.(
          state,
          makeLayout(leftWidth, 2, false),
        ) ?? [];
        const composerLines = renderComposerLines(
          this.editor,
          leftWidth,
          Math.min(3, Math.max(1, remainingHeight - pillLines.length - 2)),
          false,
        );
        const leftBodyHeight = Math.max(1, remainingHeight - pillLines.length - composerLines.length - 1);
        const leftBody = this.options.extension.renderMain(
          state,
          makeLayout(leftWidth, leftBodyHeight, false),
        );
        const leftColumn: StyledLine[] = [
          ...leftBody,
          ...pillLines,
          { spans: [{ text: "─".repeat(leftWidth), style: { fg: "muted" } }] },
          ...composerLines,
        ];

        const rightBodyHeight = Math.max(1, remainingHeight - peekHeader.length);
        const rightBody = this.childPeek.extension.renderMain(
          this.childPeek.session.getState(),
          makeLayout(rightWidth, rightBodyHeight, true),
        );
        const rightColumn = [...peekHeader, ...rightBody];
        const joined = joinColumns(leftColumn, rightColumn, leftWidth, rightWidth, remainingHeight);
        return {
          lines: [...headerLines, ...joined, ...noticeLine].slice(0, this.lastHeight),
          history: [],
        };
      }

      // Narrow (< 110 cols): full-width Child Peek
      const peekBodyHeight = Math.max(1, remainingHeight - peekHeader.length);
      const peekBody = this.childPeek.extension.renderMain(
        this.childPeek.session.getState(),
        makeLayout(this.lastWidth, peekBodyHeight, true),
      );
      return {
        lines: [...headerLines, ...peekHeader, ...peekBody, ...noticeLine].slice(0, this.lastHeight),
        history: [],
      };
    }

    // 2. Normal Coordinator / Protocol view (Wide 66/34 Dual-Column vs Narrow Single-Column)
    const slashItems = this.getMatchedSlashCommands();
    const isWide = this.lastWidth >= WIDE_MIN_COLS;
    const probeSide =
      isWide && this.options.extension.renderSidePanel
        ? this.options.extension.renderSidePanel(
            state,
            makeLayout(Math.max(24, this.lastWidth - Math.floor(this.lastWidth * 0.66) - 1), remainingHeight, false),
          )
        : [];
    const hasSidePanel = isWide && probeSide.length > 0;
    const leftWidth = hasSidePanel ? Math.floor(this.lastWidth * 0.66) : this.lastWidth;
    const rightWidth = hasSidePanel ? this.lastWidth - leftWidth - 1 : 0;

    const pillLines =
      this.options.extension.renderActionPill?.(state, makeLayout(leftWidth, 2, false)) ?? [];
    const slashLines: StyledLine[] = slashItems.slice(0, 6).map((item, idx) => {
      const selected = idx === this.slashIdx;
      const label = `/${item.id}${item.argument ? " " + item.argument : ""}`;
      return {
        bg: selected ? "menu.selected" : undefined,
        spans: [
          { text: `${selected ? "›" : " "} ${label} `, style: { fg: "accent", bold: selected } },
          { text: truncateCols(item.description, Math.max(10, leftWidth - visibleWidth(label) - 5)), style: { fg: "muted" } },
        ],
        hit: { id: "slash", data: item.id, cursor: "pointer" },
      };
    });
    const composerLines = renderComposerLines(
      this.editor,
      leftWidth,
      Math.min(3, Math.max(1, remainingHeight - pillLines.length - slashLines.length - 2)),
      false,
    );
    const leftBodyHeight = Math.max(
      1,
      remainingHeight - pillLines.length - slashLines.length - composerLines.length - 1,
    );
    const leftBody = this.options.extension.renderMain(
      state,
      makeLayout(leftWidth, leftBodyHeight, false),
    );
    const leftColumn: StyledLine[] = [
      ...leftBody,
      ...pillLines,
      ...slashLines,
      { spans: [{ text: "─".repeat(leftWidth), style: { fg: "muted" } }] },
      ...composerLines,
    ];

    if (hasSidePanel && this.options.extension.renderSidePanel) {
      const sideLines = this.options.extension.renderSidePanel(
        state,
        makeLayout(rightWidth, remainingHeight, false),
      );
      const joined = joinColumns(leftColumn, sideLines, leftWidth, rightWidth, remainingHeight);
      return {
        lines: [...headerLines, ...joined, ...noticeLine].slice(0, this.lastHeight),
        history: [],
      };
    }

    return {
      lines: [...headerLines, ...leftColumn, ...noticeLine].slice(0, this.lastHeight),
      history: [],
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.unsubConn?.();
    this.unsubSession?.();
    await this.disposeChildPeekOnly();
    await this.session?.dispose();
    this.session = null;
    this.listeners.clear();
  }
}
