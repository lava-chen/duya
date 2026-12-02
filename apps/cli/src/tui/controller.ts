import { EditorBuffer } from "./engine/index.js";
import type { AuthAccountMeta, ProviderDefinition, ResolvedModelSpec } from "@duya/ai";
import type { OAuthInteractionDriver } from "@duya/ai/auth";
import {
  getAgentCommands,
  sendAgentCommand,
  isSessionRunning,
  type DuyaSessionClient,
  type OpenSessionHandle,
  type SessionProjection,
  type SessionSummary,
} from "@duya/client";
import {
  createLoopbackOAuthDriver,
  HostModelCatalogService,
  HostModelRegistryService,
} from "@duya/client/host";
import { CODING_PROTOCOL_ID } from "@duya/agent-coding/protocol";
import type { ActorStatus, GrantSpec } from "@duya/protocol";
import {
  loadKeybindings,
  matchKeyAction,
  type KeyPressLike,
  type KeybindingDef,
} from "./keybindings.js";
import { matchSlashCommands, resolveSlashCommand, type SlashMenuItem } from "./composer/slash-commands.js";
import { resolveThemeName, type ThemeName } from "./theme.js";
import { renderModelsView } from "./views/models.js";
import { renderProvidersView } from "./views/providers.js";
import { renderSessionView } from "./views/session.js";
import { renderSessionsView } from "./views/sessions.js";
import { renderSettingsView } from "./views/settings.js";

export interface TuiModelProfile {
  id: string;
  protocol: string;
  upstreamModel: string;
}

function isTerminalActorStatus(status: ActorStatus): boolean {
  return status === "TERMINATED" || status === "FAILED";
}

function isTerminalActorError(err: unknown): boolean {
  if (err && typeof err === "object" && (err as { code?: unknown }).code === "ACTOR_TERMINATED") {
    return true;
  }
  return err instanceof Error && /\bis terminal\b/i.test(err.message);
}

export type TuiKeyEvent = KeyPressLike;

export interface TuiUiState {
  input: string;
  view: "session" | "sessions" | "settings" | "models" | "providers";
  theme: ThemeName;
  selectedSessionIdx: number;
  selectedModelIdx: number;
  selectedProviderIdx: number;
  activeModel: string | null;
  modelFilter: string;
  modelScope: "ready" | "all";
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
  catalog?: HostModelCatalogService;
  registry?: HostModelRegistryService;
  oauthDriverFactory?: (providerId: string) => OAuthInteractionDriver;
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
  private readonly catalog?: HostModelCatalogService;
  private readonly registry: HostModelRegistryService;
  private readonly oauthDriverFactory?: (providerId: string) => OAuthInteractionDriver;
  private readonly keybindings: KeybindingDef[];
  private readonly onExit?: () => void;

  private activeSession: OpenSessionHandle | null = null;
  private unsubStore: (() => void) | null = null;
  private sessionList: SessionSummary[] = [];
  private modelList: ResolvedModelSpec[] = [];
  private providerList: ProviderDefinition[] = [];
  private accountList: AuthAccountMeta[] = [];
  private listeners = new Set<() => void>();
  private ui: TuiUiState;
  readonly editor = new EditorBuffer();
  private slashIndex = 0;
  private slashPath: SlashMenuItem[] = [];
  private slashDismissed = false;
  private scrollLimit = 0;

  constructor(options: TuiControllerOptions) {
    this.client = options.sessions;
    this.harnessName = options.harnessName;
    this.cwd = options.cwd;
    this.grants = options.grants;
    this.profiles = [...(options.profiles ?? [])];
    this.catalog = options.catalog;
    this.registry = options.registry ?? new HostModelRegistryService();
    this.oauthDriverFactory = options.oauthDriverFactory;
    this.keybindings = options.keybindings ?? loadKeybindings();
    this.onExit = options.onExit;
    const defaultProfile = this.profiles[0];
    this.ui = {
      input: "",
      view: "session",
      theme: options.theme ?? resolveThemeName(),
      selectedSessionIdx: 0,
      selectedModelIdx: 0,
      selectedProviderIdx: 0,
      activeModel: defaultProfile ? `${defaultProfile.protocol}:${defaultProfile.upstreamModel}` : null,
      modelFilter: "",
      modelScope: "ready",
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

  getModels(): readonly ResolvedModelSpec[] {
    return this.modelList;
  }

  getProviders(): readonly ProviderDefinition[] {
    return this.providerList;
  }

  getAccounts(): readonly AuthAccountMeta[] {
    return this.accountList;
  }

  private catalogSource(): HostModelCatalogService | HostModelRegistryService {
    return this.catalog ?? this.registry;
  }

  async loadProviders(): Promise<void> {
    this.providerList = this.registry.listProviders();
    this.accountList = await this.registry.listAccounts();
    this.notify();
  }

  async loadModels(
    filter = "",
    scope: "ready" | "all" = this.ui.modelScope,
  ): Promise<ResolvedModelSpec[]> {
    const all =
      scope === "ready"
        ? await this.registry.listAvailableModels()
        : await this.catalogSource().listModels();
    const needle = filter.trim().toLowerCase();
    this.modelList = needle
      ? all.filter(
          (m) =>
            `${m.providerId}:${m.modelId}`.toLowerCase().includes(needle) ||
            (m.displayName?.toLowerCase().includes(needle) ?? false),
        )
      : all;
    this.modelList.sort((a, b) =>
      `${a.providerId}:${a.modelId}`.localeCompare(`${b.providerId}:${b.modelId}`),
    );
    return this.modelList;
  }

  async refreshModels(providerId?: string): Promise<void> {
    const result =
      this.ui.modelScope === "ready" && !this.catalog
        ? await this.registry.refreshAvailableModels({ providerId, force: true })
        : await this.catalogSource().refreshModels({
            providerIds: providerId ? [providerId] : undefined,
            force: true,
          });
    await this.loadModels(this.ui.modelFilter, this.ui.modelScope);
    const updated = result.refreshedScopes.length;
    const cached = result.notModifiedScopes.length;
    const errs = result.errors.size;
    this.ui = {
      ...this.ui,
      selectedModelIdx: 0,
      notice: `Catalog refreshed: ${updated} updated, ${cached} unchanged${errs ? `, ${errs} failed` : ""}`,
    };
    this.notify();
  }

  selectModel(model: ResolvedModelSpec): void {
    const key = `${model.providerId}:${model.modelId}`;
    this.ui = {
      ...this.ui,
      view: "session",
      activeModel: key,
      notice: `Model: ${key}`,
    };
    this.notify();
  }

  async loginProvider(providerId: string, apiKey?: string): Promise<void> {
    try {
      const result = apiKey
        ? await this.registry.loginApiKey({ providerId, apiKey })
        : await this.registry.loginOAuth({
            providerId,
            driver:
              this.oauthDriverFactory?.(providerId) ??
              createLoopbackOAuthDriver({
                onAuthUrl: (url) => this.showNotice(`Open login URL: ${url}`),
                onDeviceCode: (info) =>
                  this.showNotice(`Enter code ${info.userCode} at ${info.verificationUri}`),
              }),
          });
      await this.loadProviders();
      await this.loadModels(this.ui.modelFilter);
      const refreshedCount = result.refresh?.refreshedScopes.length ?? 0;
      this.ui = {
        ...this.ui,
        notice: `Logged in ${result.meta.providerId} (${result.meta.authType})${refreshedCount > 0 ? ", models synced" : ""}`,
      };
      this.notify();
    } catch (err) {
      this.showNotice(err instanceof Error ? err.message : String(err));
    }
  }

  async logoutAccount(accountId: string): Promise<void> {
    await this.registry.logout(accountId);
    await this.loadProviders();
    await this.loadModels(this.ui.modelFilter);
    this.showNotice(`Logged out ${accountId}`);
  }

  async registerModel(
    providerId: string,
    modelId: string,
    profileId?: string,
  ): Promise<void> {
    try {
      const registered = await this.registry.registerModel({
        providerId,
        modelId,
        profileId,
      });
      const idx = this.profiles.findIndex((p) => p.id === registered.profile.id);
      const summary: TuiModelProfile = {
        id: registered.profile.id,
        protocol: registered.profile.providerId,
        upstreamModel: registered.profile.modelId,
      };
      if (idx >= 0) this.profiles[idx] = summary;
      else this.profiles.push(summary);

      const key = `${registered.profile.providerId}:${registered.profile.modelId}`;
      this.ui = {
        ...this.ui,
        view: "session",
        activeModel: key,
        notice: `Registered profile "${registered.profile.id}" (${key})`,
      };
      this.notify();
    } catch (err) {
      this.showNotice(err instanceof Error ? err.message : String(err));
    }
  }

  async init(initialActorId?: string | null): Promise<void> {
    await this.refreshSessions();
    if (initialActorId) {
      await this.switchSession(initialActorId);
      return;
    }
    if (this.sessionList.length > 0) {
      const latest = this.sessionList.find((s) => !isTerminalActorStatus(s.status));
      if (latest) {
        await this.switchSession(latest.actorId);
        return;
      }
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
    if (this.ui.view === "models") {
      return renderModelsView({
        projection,
        sessions: this.sessionList,
        models: this.modelList,
        selectedModelIdx: this.ui.selectedModelIdx,
        activeModel: this.ui.activeModel,
        filter: this.ui.modelFilter,
        scope: this.ui.modelScope,
        input: this.ui.input,
        rawMode: this.ui.rawMode,
        theme: this.ui.theme,
        notice: this.ui.notice,
        cols,
        rows,
      });
    }
    if (this.ui.view === "providers") {
      return renderProvidersView({
        projection,
        sessions: this.sessionList,
        providers: this.providerList,
        accounts: this.accountList,
        selectedProviderIdx: this.ui.selectedProviderIdx,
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

  getSlashMenu(): { items: readonly SlashMenuItem[]; selected: number; path: readonly string[] } | undefined {
    if (this.ui.view !== "session" || this.slashDismissed) return undefined;
    const items = this.slashPath.length
      ? this.slashPath[this.slashPath.length - 1]?.children
      : matchSlashCommands(this.editor.text, this.activeSession ? getAgentCommands(this.activeSession.store.getSnapshot()) : []);
    return items && { items, selected: this.slashIndex, path: this.slashPath.map((item) => item.id) };
  }

  async chooseSlashCommand(id: string, completeOnly = false): Promise<void> {
    const item = this.getSlashMenu()?.items.find((command) => command.id === id);
    if (!item) return;
    if (item.children) {
      this.slashPath = [...this.slashPath, item];
      this.slashIndex = 0;
      this.notify();
      return;
    }
    if (completeOnly || item.required) {
      this.editor.text = item.argument ? `/${item.id} ` : `/${item.id}`;
      this.editor.cursor = this.editor.text.length;
      this.slashPath = [];
      this.updateInput(true);
      return;
    }
    this.slashPath = [];
    this.resetInput();
    await this.handleInputLine(item.value ?? `/${item.id}`);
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

    const slash = resolveSlashCommand(trimmed, getAgentCommands(session.store.getSnapshot()));
    if (slash?.command.owner === "agent") {
      try {
        await sendAgentCommand(session, slash.command.id, slash.argument);
        this.showNotice(`/${slash.command.id} queued`);
      } catch (err) {
        this.showNotice(err instanceof Error ? err.message : "Agent command failed");
      }
      return;
    }
    if (/^\/[a-z-]+(?:[ \t]|$)/.test(trimmed) && !slash) {
      this.showNotice(`Unknown command or invalid arguments: ${trimmed.split(/\s/)[0]}`);
      return;
    }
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
    if (slash && command === "login") {
      const arg = slash.argument.trim();
      if (!arg) {
        await this.loadProviders();
        this.ui = {
          ...this.ui,
          view: this.ui.view === "providers" ? "session" : "providers",
          selectedProviderIdx: 0,
        };
        this.notify();
        return;
      }
      const parts = arg.split(/\s+/);
      const providerId = parts[0]!;
      const apiKey = parts.slice(1).join(" ").trim() || undefined;
      const provider = this.registry.listProviders().find((p) => p.id === providerId);
      if (!provider) {
        this.showNotice(`Unknown provider: ${providerId}`);
        return;
      }
      if (!apiKey && !provider.oauth) {
        this.showNotice(`Usage: /login ${providerId} <apiKey>`);
        return;
      }
      await this.loginProvider(providerId, apiKey);
      return;
    }
    if (slash && command === "logout") {
      const target = slash.argument.trim();
      if (!target) {
        const accounts = await this.registry.listAccounts();
        if (accounts.length === 0) {
          this.showNotice("No stored provider accounts");
          return;
        }
        await this.loadProviders();
        this.ui = { ...this.ui, view: "providers", notice: "Press d to logout selected provider" };
        this.notify();
        return;
      }
      await this.logoutAccount(target);
      return;
    }
    if (slash && command === "register") {
      const arg = slash.argument.trim();
      if (!arg) {
        await this.loadModels("", "all");
        this.ui = {
          ...this.ui,
          view: "models",
          modelScope: "all",
          modelFilter: "",
          selectedModelIdx: 0,
          notice: "Press 'a' on any model to register it as a profile",
        };
        this.notify();
        return;
      }
      const [specArg, profileId] = arg.split(/\s+/, 2);
      const colonIdx = specArg!.indexOf(":");
      if (colonIdx <= 0 || colonIdx === specArg!.length - 1) {
        this.showNotice("Usage: /register <providerId>:<modelId> [profileId]");
        return;
      }
      const providerId = specArg!.slice(0, colonIdx);
      const modelId = specArg!.slice(colonIdx + 1);
      await this.registerModel(providerId, modelId, profileId);
      return;
    }
    if (slash && command === "model") {
      const arg = slash.argument.trim();
      if (arg === "refresh" || arg.startsWith("refresh ")) {
        const provider = arg.slice("refresh".length).trim() || undefined;
        await this.refreshModels(provider);
        this.ui = { ...this.ui, view: "models" };
        this.notify();
        return;
      }
      const showAll = arg === "all" || arg.startsWith("all ");
      const scope: "ready" | "all" = showAll ? "all" : "ready";
      const filter = showAll ? arg.slice("all".length).trim() : arg;
      const list = await this.loadModels(filter, scope);
      if (filter) {
        const exact = list.find(
          (m) =>
            `${m.providerId}:${m.modelId}`.toLowerCase() === filter.toLowerCase() ||
            m.modelId.toLowerCase() === filter.toLowerCase(),
        );
        if (exact) {
          this.selectModel(exact);
          return;
        }
      }
      const activeIdx = this.ui.activeModel
        ? list.findIndex((m) => `${m.providerId}:${m.modelId}` === this.ui.activeModel)
        : -1;
      const notice =
        scope === "ready" && list.length === 0
          ? "No ready providers. Run /login first, or /model all to browse"
          : null;
      this.ui = {
        ...this.ui,
        view: this.ui.view === "models" && !arg ? "session" : "models",
        modelScope: scope,
        modelFilter: filter,
        selectedModelIdx: activeIdx >= 0 ? activeIdx : 0,
        notice,
      };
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
      const mode = slash?.argument.trim();
      this.ui = { ...this.ui, rawMode: mode === "on" ? true : mode === "off" ? false : !this.ui.rawMode, scrollOffset: 0 };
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

    const continueInNewSession = async (prevStatus: ActorStatus) => {
      const nextId = await this.createAndSwitchSession();
      const nextSession = this.activeSession;
      if (nextSession) {
        await nextSession.send({ kind: "user_msg", content: [{ type: "text", text: trimmed }] });
      }
      this.ui = {
        ...this.ui,
        notice: `Previous session ${prevStatus.toLowerCase()}; continued in ${nextId.slice(0, 12)}`,
      };
    };

    const snap = session.store.getSnapshot();
    if (isTerminalActorStatus(snap.status)) {
      await continueInNewSession(snap.status);
    } else if (isSessionRunning(snap)) {
      try {
        await session.steer({ kind: "steer", content: [{ type: "text", text: trimmed }] });
        this.ui = { ...this.ui, notice: "Steer queued" };
      } catch (err) {
        if (!isTerminalActorError(err)) throw err;
        await continueInNewSession("TERMINATED");
      }
    } else {
      try {
        await session.send({ kind: "user_msg", content: [{ type: "text", text: trimmed }] });
      } catch (err) {
        if (!isTerminalActorError(err)) throw err;
        await continueInNewSession("TERMINATED");
      }
    }
    this.notify();
  }

  showNotice(notice: string): void {
    this.ui = { ...this.ui, notice };
    this.notify();
  }

  private updateInput(dismissSlash = false): void {
    this.slashIndex = 0;
    this.slashPath = [];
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

    if (this.ui.view === "models") {
      if (action === "cancel" || key.name === "escape") {
        this.ui = { ...this.ui, view: "session" };
        this.notify();
        return;
      }
      if (key.name === "up" || key.sequence === "k") {
        this.ui = {
          ...this.ui,
          selectedModelIdx: Math.max(0, this.ui.selectedModelIdx - 1),
        };
        this.notify();
        return;
      }
      if (key.name === "down" || key.sequence === "j") {
        this.ui = {
          ...this.ui,
          selectedModelIdx: Math.min(
            Math.max(0, this.modelList.length - 1),
            this.ui.selectedModelIdx + 1,
          ),
        };
        this.notify();
        return;
      }
      if (key.name === "return" || key.name === "enter") {
        const chosen = this.modelList[this.ui.selectedModelIdx];
        if (chosen) this.selectModel(chosen);
        return;
      }
      if (key.sequence === "a") {
        const chosen = this.modelList[this.ui.selectedModelIdx];
        if (chosen) await this.registerModel(chosen.providerId, chosen.modelId);
        return;
      }
      if (key.sequence === "f") {
        const nextScope: "ready" | "all" = this.ui.modelScope === "ready" ? "all" : "ready";
        await this.loadModels(this.ui.modelFilter, nextScope);
        this.ui = {
          ...this.ui,
          modelScope: nextScope,
          selectedModelIdx: 0,
          notice: `Models scope: ${nextScope}`,
        };
        this.notify();
        return;
      }
      if (key.sequence === "r") {
        await this.refreshModels();
        return;
      }
      return;
    }

    if (this.ui.view === "providers") {
      if (action === "cancel" || key.name === "escape") {
        this.ui = { ...this.ui, view: "session" };
        this.notify();
        return;
      }
      if (key.name === "up" || key.sequence === "k") {
        this.ui = {
          ...this.ui,
          selectedProviderIdx: Math.max(0, this.ui.selectedProviderIdx - 1),
        };
        this.notify();
        return;
      }
      if (key.name === "down" || key.sequence === "j") {
        this.ui = {
          ...this.ui,
          selectedProviderIdx: Math.min(
            Math.max(0, this.providerList.length - 1),
            this.ui.selectedProviderIdx + 1,
          ),
        };
        this.notify();
        return;
      }
      if (key.name === "return" || key.name === "enter") {
        const chosen = this.providerList[this.ui.selectedProviderIdx];
        if (chosen) {
          if (chosen.oauth) {
            await this.loginProvider(chosen.id);
          } else {
            this.showNotice(`Run /login ${chosen.id} <apiKey> to configure API key`);
          }
        }
        return;
      }
      if (key.sequence === "d") {
        const chosen = this.providerList[this.ui.selectedProviderIdx];
        const acc = chosen ? this.accountList.find((a) => a.providerId === chosen.id) : undefined;
        if (acc) await this.logoutAccount(acc.accountId);
        else this.showNotice("Selected provider has no stored account");
        return;
      }
      return;
    }

    const menu = this.getSlashMenu();
    if (menu) {
      if (action === "cancel" || key.name === "escape") {
        if (this.slashPath.length) {
          this.slashPath = this.slashPath.slice(0, -1);
          this.slashIndex = 0;
        } else {
          this.slashDismissed = true;
        }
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
