import { EditorBuffer } from "@duya/tui";
import {
  isSessionRunning,
  type DuyaSessionClient,
  type OpenSessionHandle,
  type SessionProjection,
  type SessionSummary,
} from "@duya/client";
import { CODING_PROTOCOL_ID } from "@duya/harness/agents/coding/protocol";
import type { GrantSpec } from "@duya/protocol";
import {
  loadKeybindings,
  matchKeyAction,
  type KeyPressLike,
  type KeybindingDef,
} from "./keybindings.js";
import { matchSlashCommands, resolveSlashCommand, type SlashMenuItem } from "./composer/slash-commands.js";
import { resolveThemeName, type ThemeName } from "./theme.js";
import { renderSessionView } from "./views/session.js";
import { renderSessionsView } from "./views/sessions.js";
import { renderSettingsView } from "./views/settings.js";

export interface TuiModelProfile {
  id: string;
  protocol: string;
  upstreamModel: string;
}

export type TuiKeyEvent = KeyPressLike;

export interface TuiUiState {
  input: string;
  view: "session" | "sessions" | "settings";
  theme: ThemeName;
  selectedSessionIdx: number;
  scrollOffset: number;
  rawMode: boolean;
  notice: string | null;
}

export interface TuiControllerOptions {
  sessions: DuyaSessionClient;
  harnessName: string;
  cwd: string;
  grants: GrantSpec[];
  profiles?: TuiModelProfile[];
  theme?: ThemeName;
  keybindings?: KeybindingDef[];
  initialActorId?: string | null;
  onExit?: () => void;
}

export class TuiController {
  private readonly client: DuyaSessionClient;
  private readonly harnessName: string;
  private readonly cwd: string;
  private readonly grants: GrantSpec[];
  private readonly profiles: TuiModelProfile[];
  private readonly keybindings: KeybindingDef[];
  private readonly onExit?: () => void;

  private activeSession: OpenSessionHandle | null = null;
  private unsubStore: (() => void) | null = null;
  private sessionList: SessionSummary[] = [];
  private listeners = new Set<() => void>();
  private ui: TuiUiState;
  readonly editor = new EditorBuffer();
  private slashIndex = 0;
  private slashDismissed = false;
  private scrollLimit = 0;

  constructor(options: TuiControllerOptions) {
    this.client = options.sessions;
    this.harnessName = options.harnessName;
    this.cwd = options.cwd;
    this.grants = options.grants;
    this.profiles = options.profiles ?? [];
    this.keybindings = options.keybindings ?? loadKeybindings();
    this.onExit = options.onExit;
    this.ui = {
      input: "",
      view: "session",
      theme: options.theme ?? resolveThemeName(),
      selectedSessionIdx: 0,
      scrollOffset: 0,
      rawMode: false,
      notice: null,
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const l of this.listeners) l();
  }

  getUiState(): TuiUiState {
    return this.ui;
  }

  getSessions(): SessionSummary[] {
    return this.sessionList;
  }

  getActiveProjection(): SessionProjection {
    if (!this.activeSession) {
      throw new Error("TuiController not initialized");
    }
    return this.activeSession.store.getSnapshot();
  }

  getActiveSession(): OpenSessionHandle | null {
    return this.activeSession;
  }

  async init(initialActorId?: string | null): Promise<void> {
    await this.refreshSessions();
    if (initialActorId) {
      await this.switchSession(initialActorId);
      return;
    }
    if (this.sessionList.length > 0) {
      const latest = this.sessionList.find((s) => s.status !== "TERMINATED") ?? this.sessionList[0]!;
      await this.switchSession(latest.actorId);
      return;
    }
    await this.createAndSwitchSession();
  }

  async refreshSessions(): Promise<SessionSummary[]> {
    this.sessionList = await this.client.listSessionSummaries();
    this.notify();
    return this.sessionList;
  }

  async createAndSwitchSession(): Promise<string> {
    const spawned = await this.client.createSession({
      harnessSpec: { type: "template", name: this.harnessName },
      protocol: CODING_PROTOCOL_ID,
      mounts: [{ virtual_path: "/workspace", host_path: this.cwd, mode: "read_write" }],
      grants: this.grants,
    });
    await this.refreshSessions();
    await this.switchSession(spawned.actor_id);
    return spawned.actor_id;
  }

  async switchSession(actorId: string): Promise<void> {
    if (this.unsubStore) {
      this.unsubStore();
      this.unsubStore = null;
    }
    if (this.activeSession) {
      await this.activeSession.close().catch(() => {});
      this.activeSession = null;
    }

    const handle = await this.client.openSession(actorId);
    this.activeSession = handle;
    this.unsubStore = handle.store.subscribe(() => {
      this.notify();
    });
    this.ui = {
      ...this.ui,
      view: "session",
      scrollOffset: 0,
    };
    this.notify();
  }

  render(cols: number, rows: number): string {
    if (!this.activeSession) return "Initializing Duya...";
    const projection = this.activeSession.store.getSnapshot();
    if (this.ui.view === "sessions") {
      return renderSessionsView({
        projection,
        sessions: this.sessionList,
        selectedSessionIdx: this.ui.selectedSessionIdx,
        input: this.ui.input,
        rawMode: this.ui.rawMode,
        theme: this.ui.theme,
        notice: this.ui.notice,
        cols,
        rows,
      });
    }
    if (this.ui.view === "settings") {
      return renderSettingsView({
        projection,
        sessions: this.sessionList,
        keybindings: this.keybindings,
        profiles: this.profiles,
        input: this.ui.input,
        rawMode: this.ui.rawMode,
        theme: this.ui.theme,
        notice: this.ui.notice,
        cols,
        rows,
      });
    }
    return renderSessionView({
      projection,
      sessions: this.sessionList,
      input: this.ui.input,
      scrollOffset: this.ui.scrollOffset,
      rawMode: this.ui.rawMode,
      theme: this.ui.theme,
      notice: this.ui.notice,
      cols,
      rows,
    });
  }

  getSlashMenu(): { items: readonly SlashMenuItem[]; selected: number } | undefined {
    if (this.ui.view !== "session" || this.slashDismissed) return undefined;
    const items = matchSlashCommands(this.editor.text);
    return items && { items, selected: this.slashIndex };
  }

  async chooseSlashCommand(id: string, completeOnly = false): Promise<void> {
    const item = this.getSlashMenu()?.items.find((command) => command.id === id);
    if (!item) return;
    if (completeOnly || item.required) {
      this.editor.text = `/${item.id}${item.argument ? " " : ""}`;
      this.editor.cursor = this.editor.text.length;
      this.updateInput(true);
      return;
    }
    this.resetInput();
    await this.handleInputLine(`/${item.id}`);
  }

  setScrollLimit(limit: number): void {
    this.scrollLimit = limit;
    if (this.ui.scrollOffset > limit) this.ui = { ...this.ui, scrollOffset: limit };
  }

  async handleInputLine(rawLine: string): Promise<void> {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    const session = this.activeSession;
    if (!session) return;

    this.ui = { ...this.ui, notice: null };

    const slash = resolveSlashCommand(trimmed);
    const command = slash?.command.id;
    if (command === "quit") {
      this.onExit?.();
      return;
    }
    if (command === "sessions") {
      await this.refreshSessions();
      const idx = Math.max(
        0,
        this.sessionList.findIndex((s) => s.actorId === session.actorId),
      );
      this.ui = { ...this.ui, view: "sessions", selectedSessionIdx: idx };
      this.notify();
      return;
    }
    if (command === "settings") {
      this.ui = { ...this.ui, view: this.ui.view === "settings" ? "session" : "settings" };
      this.notify();
      return;
    }
    if (command === "new") {
      const id = await this.createAndSwitchSession();
      this.ui = { ...this.ui, notice: `Created session ${id.slice(0, 12)}` };
      this.notify();
      return;
    }
    if (slash && command === "switch") {
      const target = slash.argument;
      if (!target) {
        this.showNotice("Usage: /switch <session ID>");
        return;
      }
      await this.refreshSessions();
      const match = this.sessionList.find(
        (s) => s.actorId === target || s.actorId.startsWith(target),
      );
      if (!match) {
        this.ui = { ...this.ui, notice: `No session matching "${target}"` };
        this.notify();
        return;
      }
      await this.switchSession(match.actorId);
      this.ui = { ...this.ui, notice: `Switched to ${match.actorId.slice(0, 12)}` };
      this.notify();
      return;
    }
    if (slash && command === "fork") {
      const arg = slash.argument;
      const parsed = arg ? Number(arg) : null;
      const atCpSeq = parsed !== null && Number.isInteger(parsed) && parsed > 0 ? parsed : null;
      const forked = await session.fork({ atCpSeq });
      await this.refreshSessions();
      await this.switchSession(forked.actor_id);
      this.ui = { ...this.ui, notice: `Forked to ${forked.actor_id.slice(0, 12)}` };
      this.notify();
      return;
    }
    if (command === "cancel") {
      await session.cancel("user_cancelled");
      this.ui = { ...this.ui, notice: "Cancel signal sent" };
      this.notify();
      return;
    }
    if (command === "approve") {
      const trap = session.store.getSnapshot().pendingTraps[0];
      if (!trap) {
        this.ui = { ...this.ui, notice: "No pending trap" };
        this.notify();
        return;
      }
      await session.approveTrap(trap.trap_id);
      this.ui = { ...this.ui, notice: `Approved trap ${trap.trap_id.slice(0, 10)}` };
      this.notify();
      return;
    }
    if (command === "deny") {
      const trap = session.store.getSnapshot().pendingTraps[0];
      if (!trap) {
        this.ui = { ...this.ui, notice: "No pending trap" };
        this.notify();
        return;
      }
      await session.denyTrap(trap.trap_id);
      this.ui = { ...this.ui, notice: `Denied trap ${trap.trap_id.slice(0, 10)}` };
      this.notify();
      return;
    }
    if (command === "raw") {
      this.ui = { ...this.ui, rawMode: !this.ui.rawMode, scrollOffset: 0 };
      this.notify();
      return;
    }
    if (slash && command === "theme") {
      const arg = slash.argument.toLowerCase();
      const nextTheme: ThemeName =
        arg === "dark" || arg === "light"
          ? arg
          : this.ui.theme === "dark"
            ? "light"
            : "dark";
      this.ui = { ...this.ui, theme: nextTheme, notice: `Theme: ${nextTheme}` };
      this.notify();
      return;
    }

    const snap = session.store.getSnapshot();
    if (isSessionRunning(snap)) {
      await session.steer({ kind: "steer", content: [{ type: "text", text: trimmed }] });
      this.ui = { ...this.ui, notice: "Steer queued" };
    } else {
      await session.send({ kind: "user_msg", content: [{ type: "text", text: trimmed }] });
    }
    this.notify();
  }

  showNotice(notice: string): void {
    this.ui = { ...this.ui, notice };
    this.notify();
  }

  private updateInput(dismissSlash = false): void {
    this.slashIndex = 0;
    this.slashDismissed = dismissSlash;
    this.ui = { ...this.ui, input: this.editor.text };
    this.notify();
  }

  private resetInput(): void {
    this.editor.text = "";
    this.editor.cursor = 0;
    this.ui = { ...this.ui, scrollOffset: 0 };
    this.updateInput();
  }

  insertText(text: string): void {
    if (this.ui.view !== "session") return;
    this.editor.insert(text);
    this.updateInput();
  }

  moveCursor(offset: number): void {
    if (this.ui.view !== "session") return;
    this.editor.cursor = Math.max(0, Math.min(this.editor.text.length, offset));
    this.notify();
  }

  async handleKey(key: TuiKeyEvent): Promise<void> {
    const action = matchKeyAction(key, this.keybindings);

    if (action === "quit") {
      this.onExit?.();
      return;
    }
    if (action === "sessions") {
      await this.handleInputLine("/sessions");
      return;
    }
    if (action === "settings") {
      await this.handleInputLine("/settings");
      return;
    }
    if (action === "new-session") {
      await this.handleInputLine("/new");
      return;
    }
    if (action === "toggle-raw") {
      await this.handleInputLine("/raw");
      return;
    }
    if (action === "toggle-theme") {
      await this.handleInputLine("/theme");
      return;
    }

    if (this.ui.view === "sessions") {
      if (action === "cancel" || key.name === "escape") {
        this.ui = { ...this.ui, view: "session" };
        this.notify();
        return;
      }
      if (key.name === "up" || key.sequence === "k") {
        this.ui = {
          ...this.ui,
          selectedSessionIdx: Math.max(0, this.ui.selectedSessionIdx - 1),
        };
        this.notify();
        return;
      }
      if (key.name === "down" || key.sequence === "j") {
        this.ui = {
          ...this.ui,
          selectedSessionIdx: Math.min(
            Math.max(0, this.sessionList.length - 1),
            this.ui.selectedSessionIdx + 1,
          ),
        };
        this.notify();
        return;
      }
      if (key.name === "return" || key.name === "enter") {
        const chosen = this.sessionList[this.ui.selectedSessionIdx];
        if (chosen) await this.switchSession(chosen.actorId);
        return;
      }
      if (key.sequence === "n") {
        await this.createAndSwitchSession();
        return;
      }
      return;
    }

    if (this.ui.view === "settings") {
      if (action === "cancel" || key.name === "escape") {
        this.ui = { ...this.ui, view: "session" };
        this.notify();
        return;
      }
      if (key.sequence === "t") {
        await this.handleInputLine("/theme");
        return;
      }
      if (key.sequence === "r") {
        await this.handleInputLine("/raw");
        return;
      }
      return;
    }

    const menu = this.getSlashMenu();
    if (menu) {
      if (action === "cancel" || key.name === "escape") {
        this.slashDismissed = true;
        this.notify();
        return;
      }
      if (key.name === "up" || key.name === "down" || key.name === "tab") {
        if (key.name === "tab") {
          const choice = menu.items[menu.selected];
          if (choice) await this.chooseSlashCommand(choice.id, true);
        } else if (menu.items.length) {
          const step = key.name === "up" ? -1 : 1;
          this.slashIndex = (menu.selected + step + menu.items.length) % menu.items.length;
          this.notify();
        }
        return;
      }
      if ((key.name === "return" || key.name === "enter") && !key.shift && !key.meta) {
        const choice = menu.items[menu.selected];
        if (choice) {
          await this.chooseSlashCommand(choice.id);
          return;
        }
      }
    }

    const snap = this.activeSession?.store.getSnapshot();

    if (
      snap &&
      snap.pendingTraps.length > 0 &&
      this.ui.input.length === 0 &&
      (key.sequence === "y" || key.sequence === "n")
    ) {
      await this.handleInputLine(key.sequence === "y" ? "/approve" : "/deny");
      return;
    }

    if ((action === "cancel" || key.name === "escape") && snap && isSessionRunning(snap)) {
      await this.handleInputLine("/cancel");
      return;
    }

    if (action === "scroll-up" || key.name === "pageup") {
      this.ui = { ...this.ui, scrollOffset: Math.min(this.scrollLimit, this.ui.scrollOffset + 5) };
      this.notify();
      return;
    }
    if (action === "scroll-down" || key.name === "pagedown") {
      this.ui = { ...this.ui, scrollOffset: Math.max(0, this.ui.scrollOffset - 5) };
      this.notify();
      return;
    }

    if (key.name === "return" || key.name === "enter") {
      if (key.shift || key.meta) {
        this.insertText("\n");
        return;
      }
      const line = this.ui.input;
      this.resetInput();
      await this.handleInputLine(line);
      return;
    }

    if (key.name === "backspace" || key.name === "delete") {
      this.editor.remove(key.name === "backspace" ? -1 : 1);
      this.updateInput();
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

  async dispose(): Promise<void> {
    if (this.unsubStore) {
      this.unsubStore();
      this.unsubStore = null;
    }
    if (this.activeSession) {
      await this.activeSession.close().catch(() => {});
      this.activeSession = null;
    }
  }
}
