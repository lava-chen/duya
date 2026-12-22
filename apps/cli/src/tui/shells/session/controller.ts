import type { MarketplacePort } from "@duya/plugin";
import { MarketplaceBrowser } from "./views/marketplace.js";
import type {TuiExtensionCommand} from "@duya/tui";
import { hasSessionCallGrant, adaptMentionEdit, detectComposerTrigger, insertMention, trimMentionDraft,
  type ComposerInputContribution, type MentionBinding, type MentionCandidate, type MentionDraft } from "@duya/plugin/session";
import { safeReviewText, type TuiAutoReview, type TuiAutoReviewResult } from "../../auto-review.js";
import path from "node:path";
import { applySessionProfile, autoWorkspaceGrants, HOST_PROFILE_NOTICE, parseNewSessionProfile, type NewSessionProfile, type TuiAutoWorkspace } from "../../session-profile.js";
import { EditorBuffer } from "../../engine/index.js";
import type { AuthAccountMeta, ProviderDefinition } from "@duya/ai";
import type { OAuthInteractionDriver } from "@duya/ai/auth";
import { createLocalWorkspaceBinding, type SessionSummary } from "@duya/client";
import {
  AGENT_COMMANDS_ENTRY,
  buildAgentCommandMessage,
  readAgentCommands,
  validateCommandArgument,
  type AgentCommandDescriptor,
} from "@duya/plugin";
import { type DuyaSessionClient, type OpenSessionHandle } from "../../../agent-session.js";
import {
  HostModelCatalogService,
  HostModelRegistryService,
} from "@duya/client/host";
import type { ActorStatus, EnvironmentBinding, GrantSpec, JsonValue } from "@duya-ai/protocol";
import type { InteractionPresentation } from "@duya/tui";
import type {
  TuiAgentClientAction,
  TuiHarnessChoice,
  TuiHostInteraction,
  TuiSessionCapabilityRegistration,
  TuiSessionJob,
} from "../../extensions/types.js";
import {
  loadKeybindings,
  matchKeyAction,
  type KeyPressLike,
  type KeybindingDef,
} from "../../keybindings.js";
import { matchSlashCommands, resolveSlashCommand, type SlashMenuItem } from "./composer/slash-commands.js";
import { ModelService, type TuiModelProfile, type TuiModelOption } from "../../runtime/model-service.js";
import { readLocalModelBadges } from "../../runtime/local-model-status.js";
import { SessionHub } from "../../runtime/session-hub.js";
import { resolveThemeName, type ThemeName } from "../../theme.js";
import { renderModelsView } from "./views/models.js";
import { renderProvidersView } from "./views/providers.js";
import { renderSessionView } from "./views/session.js";
import { renderSessionsView } from "./views/sessions.js";
import { renderSettingsView } from "./views/settings.js";

export type { TuiModelProfile } from "../../runtime/model-service.js";

function isTerminalActorStatus(status: ActorStatus): boolean {
  return status === "TERMINATED" || status === "FAILED";
}

function hasActiveTurn(session?: OpenSessionHandle | null): boolean {
  const activity = session?.store.activity?.();
  return activity === "running" || activity === "waiting";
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
  view: "session" | "sessions" | "settings" | "models" | "providers" | "auto-review" | "marketplace";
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
  listComposerResources?: (prefix:string) => Promise<readonly {resource:string}[]>;
  getPluginCommands?: () => readonly TuiExtensionCommand[];
  resolveComposerInput?: (protocol:string|null)=>ComposerInputContribution | undefined;
  harnessName: string;
  cwd: string;
  environment?: EnvironmentBinding;
  startNewSession?: boolean;
  grants: GrantSpec[];
  harnessChoices?: ReadonlyArray<TuiHarnessChoice>;
  agentClientCommands?: ReadonlyMap<string, readonly AgentCommandDescriptor[]>;
  runAgentClientAction?: TuiAgentClientAction;
  runHostInteraction?: TuiHostInteraction;
  provisionAutoWorkspace?: TuiAutoWorkspace;
  autoReview?: TuiAutoReview;
  marketplace?: MarketplacePort;
  defaultProtocol?: string | null;
  defaultTraits?: ReadonlyArray<string>;
  profiles?: TuiModelProfile[];
  catalog?: HostModelCatalogService;
  registry?: HostModelRegistryService;
  mountModelProfile?: (id: string) => Promise<void>;
  readModelServiceStatus?: () => Promise<unknown>;
  oauthDriverFactory?: (providerId: string) => OAuthInteractionDriver;
  theme?: ThemeName;
  keybindings?: KeybindingDef[];
  initialActorId?: string | null;
  formatInteractionResponse?: (pending: InteractionPresentation, rawInput: string) => JsonValue;
  /** Resolves agent-contributed session capabilities for a protocol. */
  resolveSessionCapability?: (protocol: string | null, id: string) => TuiSessionCapabilityRegistration | undefined;
  onExit?: () => void;
}

export class TuiController {
  private readonly harnessName: string;
  private readonly harnessChoices: readonly TuiHarnessChoice[];
  private sessionHarnessFilter: string | null = null;
  private readonly defaultProtocol: string | null;
  private readonly defaultTraits: string[];
  private readonly cwd: string;
  private readonly environment: EnvironmentBinding;
  private readonly startNewSession: boolean;
  private readonly extraRoots = new Map<string, Set<string>>();
  private readonly grants: GrantSpec[];
  private readonly agentClientCommands: ReadonlyMap<string, readonly AgentCommandDescriptor[]>;
  private readonly runAgentClientAction?: TuiAgentClientAction;
  private readonly runHostInteraction?: TuiHostInteraction;
  private readonly provisionAutoWorkspace?: TuiAutoWorkspace;
  private readonly autoReview?: TuiAutoReview;
  private readonly marketplace?: MarketplaceBrowser;
  private marketplaceReturnView: "session" | "settings" = "session";
  private reviewScreen?: { result?: TuiAutoReviewResult; lines: string[]; offset: number; pending?: { trapId: string; actorId: string } };
  private reviewBusy = false;
  private readonly keybindings: KeybindingDef[];
  private readonly formatInteractionResponse: (
    pending: InteractionPresentation,
    rawInput: string,
  ) => JsonValue;
  private readonly resolveSessionCapability?: TuiControllerOptions["resolveSessionCapability"];
  private readonly onExit?: () => void;

  private readonly hub: SessionHub;
  private readonly models: ModelService;
  private readonly mountModelProfile?: (id: string) => Promise<void>;
  private modelSwitchPending = false;
  private readonly readModelServiceStatus?: () => Promise<unknown>;
  private modelServiceBadges: ReadonlyMap<string, string> = new Map();
  private modelStatusTimer?: ReturnType<typeof setTimeout>;
  private modelStatusPending = false;
  private disposed = false;
  private readonly unsubHub: () => void;
  private listeners = new Set<() => void>();
  private ui: TuiUiState;
  readonly editor = new EditorBuffer();
  private readonly getPluginCommands?: TuiControllerOptions["getPluginCommands"];
  private readonly listComposerResources?: TuiControllerOptions["listComposerResources"];
  private readonly mentionClient: DuyaSessionClient;
  private readonly resolveComposerInput?: TuiControllerOptions["resolveComposerInput"];
  private composerActor?: string;
  private readonly composerDrafts=new Map<string,MentionDraft & {cursor:number}>();
  private mentionOwner: string | undefined;
  private mentions: readonly MentionBinding[] = [];
  private mentionSearch?: {actorId:string;key:string;items:readonly MentionCandidate[];abort:AbortController};
  private slashIndex = 0;
  private slashPath: SlashMenuItem[] = [];
  private slashDismissed = false;
  private scrollLimit = 0;

  constructor(options: TuiControllerOptions) {
    this.getPluginCommands=options.getPluginCommands;
    this.listComposerResources=options.listComposerResources;
    this.mentionClient=options.sessions;
    this.resolveComposerInput=options.resolveComposerInput;
    this.harnessName = options.harnessName;
    this.harnessChoices = options.harnessChoices ?? [];
    this.defaultProtocol = options.defaultProtocol ?? null;
    this.defaultTraits = options.defaultTraits ? [...options.defaultTraits] : [];
    this.cwd = options.cwd;
    this.environment = options.environment ?? createLocalWorkspaceBinding(this.cwd);
    this.startNewSession = options.startNewSession ?? false;
    this.grants = options.grants;
    this.agentClientCommands = options.agentClientCommands ?? new Map();
    this.runAgentClientAction = options.runAgentClientAction;
    this.keybindings = options.keybindings ?? loadKeybindings();
    this.runHostInteraction = options.runHostInteraction;
    this.provisionAutoWorkspace = options.provisionAutoWorkspace;
    this.autoReview = options.autoReview;
    this.marketplace = options.marketplace && new MarketplaceBrowser(options.marketplace, () => this.notify());
    this.formatInteractionResponse =
      options.formatInteractionResponse ?? ((_pending, rawInput) => rawInput);
    this.resolveSessionCapability = options.resolveSessionCapability;
    this.onExit = options.onExit;
    this.hub = new SessionHub({ client: options.sessions });
    this.unsubHub = this.hub.subscribe(() => {
      const next=this.hub.getActive()?.actorId;
      if(next!==this.composerActor){
        if(this.composerActor) this.composerDrafts.set(this.composerActor,{
          text:this.editor.text,mentions:this.mentionOwner===this.composerActor?this.mentions:[],cursor:this.editor.cursor,
        });
        this.composerActor=next;
        const restored=next?this.composerDrafts.get(next):undefined;
        this.editor.text=restored?.text??"";
        this.editor.cursor=restored?.cursor??0;
        this.mentions=restored?.mentions??[];
        this.mentionOwner=next;
        this.updateInput(true);
      } else this.notify();
    });
    this.mountModelProfile = options.mountModelProfile;
    this.readModelServiceStatus = options.readModelServiceStatus;
    this.models = new ModelService({
      profiles: options.profiles,
      catalog: options.catalog,
      registry: options.registry,
      oauthDriverFactory: options.oauthDriverFactory,
    });
    const defaultProfile = this.models.getProfiles()[0];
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
    this.updateModelStatusPolling();
    for (const l of this.listeners) l();
  }

  private updateModelStatusPolling(): void {
    if (this.disposed || this.ui.view !== "models") {
      clearTimeout(this.modelStatusTimer);
      this.modelStatusTimer = undefined;
      this.modelServiceBadges = new Map();
      return;
    }
    const readStatus = this.readModelServiceStatus;
    if (!readStatus || this.modelStatusTimer || this.modelStatusPending) return;
    void this.refreshModelServiceStatus(readStatus);
  }

  private async refreshModelServiceStatus(readStatus: () => Promise<unknown>): Promise<void> {
    this.modelStatusPending = true;
    let next: ReadonlyMap<string, string> = new Map();
    try {
      next = readLocalModelBadges(await readStatus());
    } catch {
      // Older Kernels and transient RPC errors must not block the model picker.
    } finally {
      this.modelStatusPending = false;
    }
    if (this.disposed || this.ui.view !== "models") return;
    this.modelStatusTimer = setTimeout(() => {
      this.modelStatusTimer = undefined;
      this.updateModelStatusPolling();
    }, 1000);
    this.modelStatusTimer.unref();
    if (next.size !== this.modelServiceBadges.size
      || [...next].some(([id, label]) => this.modelServiceBadges.get(id) !== label)) {
      this.modelServiceBadges = next;
      this.notify();
    }
  }

  /** Reads an agent-contributed session value, or undefined when unsupported. */
  private sessionValue(session: OpenSessionHandle | null | undefined, id: string): string | undefined {
    if (!session) return undefined;
    const capability = this.resolveSessionCapability?.(session.protocol, id);
    return capability?.read?.(session.store.getSnapshot());
  }

  /** Reads an agent-contributed value for the active session. */
  getSessionValue(id: string): string | undefined {
    return this.sessionValue(this.hub.getActive(), id);
  }

  /**
   * Reads the session's background jobs through the agent's own capability.
   *
   * Returns `undefined` when the harness declares no jobs capability, so the
   * host can tell "no jobs" apart from "this harness has no job concept".
   */
  private sessionJobs(session: OpenSessionHandle | null | undefined): readonly TuiSessionJob[] | undefined {
    if (!session) return undefined;
    const capability = this.resolveSessionCapability?.(session.protocol, "jobs");
    return capability?.jobs?.(session.store.getSnapshot(), session.actorId);
  }

  getUiState(): TuiUiState {
    const session = this.hub.getActive();
    const profileId = this.sessionValue(session, "model-profile") ?? "default";
    const profile = this.models.getProfiles().find(item => item.id === profileId);
    return { ...this.ui, activeModel: profile ? `${profile.protocol}:${profile.upstreamModel}` : profileId === "default" ? null : profileId };
  }

  getSessions(): SessionSummary[] {
    return this.hub.getSummaries();
  }

  private harnessFor(session: SessionSummary | undefined): TuiHarnessChoice | undefined {
    if (!session) return undefined;
    if (session.harnessName) return this.harnessChoices.find(choice => choice.name === session.harnessName);
    const matching = this.harnessChoices.filter(choice => choice.protocol === session.protocol);
    return matching.length === 1 ? matching[0] : undefined;
  }

  getSessionOverview() {
    const sessions = this.hub.getSummaries();
    const current = this.sessionHarnessFilter;
    return {
      tabs: [null, ...this.harnessChoices.map(choice => choice.name)],
      current,
      sessions: current === null ? sessions : sessions.filter(session => this.harnessFor(session)?.name === current),
    };
  }

  selectOverviewHarness(harness: string | null): void {
    if (harness !== null && !this.harnessChoices.some(choice => choice.name === harness)) return;
    this.sessionHarnessFilter = harness;
    const { sessions } = this.getSessionOverview();
    const actorId = this.hub.getActive()?.actorId;
    this.ui = {
      ...this.ui, view: "sessions", notice: null,
      selectedSessionIdx: Math.max(0, sessions.findIndex(session => session.actorId === actorId)),
    };
    this.notify();
  }

  getActiveProjection(): import("@duya/plugin/session").SessionProjection {
    const active = this.hub.getActive();
    if (!active) {
      throw new Error("TuiController not initialized");
    }
    return active.store.getSnapshot();
  }

  getActiveSession(): OpenSessionHandle | null {
    return this.hub.getActive();
  }

  getModels(): readonly TuiModelOption[] {
    return this.models.getModels();
  }

  getProviders(): readonly ProviderDefinition[] {
    return this.models.getProviders();
  }

  getAccounts(): readonly AuthAccountMeta[] {
    return this.models.getAccounts();
  }

  async loadProviders(): Promise<void> {
    await this.models.loadProviders();
    this.notify();
  }

  async loadModels(
    filter = "",
    scope: "ready" | "all" = this.ui.modelScope,
  ): Promise<TuiModelOption[]> {
    return this.models.loadModels(filter, scope);
  }

  async refreshModels(providerId?: string): Promise<void> {
    const { updated, cached, failed } = await this.models.refreshModels(
      this.ui.modelScope,
      this.ui.modelFilter,
      providerId,
    );
    this.ui = {
      ...this.ui,
      selectedModelIdx: 0,
      notice: `Catalog refreshed: ${updated} updated, ${cached} unchanged${failed ? `, ${failed} failed` : ""}`,
    };
    this.notify();
  }

  async selectModel(model: TuiModelOption): Promise<void> {
    const session = this.hub.getActive();
    if (!session || this.modelSwitchPending) return;
    if (model.profileIssue) {
      this.showNotice(model.profileIssue);
      return;
    }
    const selectModel = this.resolveSessionCapability?.(session.protocol, "select-model");
    if (!selectModel?.run) {
      this.showNotice("This Harness does not support switching models in an existing session.");
      return;
    }
    if (hasActiveTurn(session)) {
      this.showNotice("Finish or cancel the current turn before switching models.");
      return;
    }
    this.modelSwitchPending = true;
    try {
      let profileId = model.profileId;
      if (!profileId || model.catalogSelection) {
        if (!this.mountModelProfile) throw new Error("This client cannot activate catalog models.");
        // Recheck credentials on selection, even if the picker was opened before logout.
        const profile = await this.models.registry.saveCatalogSelection(model.providerId, model.modelId);
        if (profileId && profileId !== profile.id) {
          throw new Error("The account for this saved selection has changed. Reopen the model picker.");
        }
        profileId = profile.id;
        await this.mountModelProfile(profileId);
        this.models.refreshProfiles();
      }
      if (this.disposed || this.hub.getActive()?.actorId !== session.actorId) return;
      if (hasActiveTurn(session)) {
        this.showNotice("Finish or cancel the current turn before switching models.");
        return;
      }
      await selectModel.run(session, profileId);
      if (this.disposed || this.hub.getActive()?.actorId !== session.actorId) return;
      const label = model.profileId && !model.catalogSelection ? `${profileId} (${model.modelId})` : `${model.providerId}:${model.modelId}`;
      this.ui = { ...this.ui, view: "session", notice: `Model: ${label}` };
      this.notify();
    } catch (error) {
      this.showNotice(error instanceof Error ? error.message : "Unable to switch models");
    } finally {
      this.modelSwitchPending = false;
    }
  }

  async loginProvider(providerId: string, apiKey?: string): Promise<void> {
    try {
      const result = await this.models.loginProvider(providerId, apiKey, (msg) =>
        this.showNotice(msg),
      );
      await this.loadModels(this.ui.modelFilter);
      this.ui = {
        ...this.ui,
        notice: `Logged in ${result.providerId} (${result.authType})${result.refreshedCount > 0 ? ", models synced" : ""}`,
      };
      this.notify();
    } catch (err) {
      this.showNotice(err instanceof Error ? err.message : String(err));
    }
  }

  async logoutAccount(accountId: string): Promise<void> {
    await this.models.logoutAccount(accountId);
    await this.loadModels(this.ui.modelFilter);
    this.showNotice(`Logged out ${accountId}`);
  }

  async registerModel(
    providerId: string,
    modelId: string,
    profileId?: string,
  ): Promise<void> {
    try {
      const { profileId: id, modelKey } = await this.models.registerModel(
        providerId,
        modelId,
        profileId,
      );
      this.ui = {
        ...this.ui,
        view: "session",
        notice: `Registered profile "${id}" (${modelKey}). Reopen TUI to mount new profiles.`,
      };
      this.notify();
    } catch (err) {
      this.showNotice(err instanceof Error ? err.message : String(err));
    }
  }

  async init(initialActorId?: string | null): Promise<void> {
    if (this.harnessName && this.startNewSession && !initialActorId) {
      await this.createAndSwitchSession();
      return;
    }
    const summaries = await this.refreshSessions();
    if (initialActorId) {
      await this.switchSession(initialActorId);
      return;
    }
    if (summaries.length > 0) {
      const latest = summaries.find((s) => !isTerminalActorStatus(s.status));
      if (latest) {
        await this.switchSession(latest.actorId);
        return;
      }
    }
    if (this.harnessName) {
      await this.createAndSwitchSession();
    } else {
      this.showNotice("No Harness installed or enabled. Run duya plugin install-local <artifact-directory> --trust.");
    }
  }

  async refreshSessions(): Promise<SessionSummary[]> {
    return this.hub.refreshSummaries();
  }

  private currentEnvironment(): EnvironmentBinding {
    return this.hub.getActive()?.environment ?? this.environment;
  }

  async createAndSwitchSession(profile?: NewSessionProfile, choice?: TuiHarnessChoice): Promise<string> {
    const name = choice?.name ?? this.harnessName;
    if (!name) {
      throw new Error("No agent harness registered. Install or enable a harness plugin.");
    }
    const current = this.currentEnvironment();
    let environment: EnvironmentBinding;
    if (profile === "auto") {
      if (!this.provisionAutoWorkspace) throw new Error("Auto workspace provisioning is unavailable in this client.");
      environment = await this.provisionAutoWorkspace(current);
    } else {
      const roots = [...current.workspace.roots];
      const existingPaths = new Set(roots.map((root) => root.path));
      for (const root of this.extraRoots.get(current.environment.id) ?? []) {
        if (!existingPaths.has(root)) roots.push({ path: root, mode: "read_write" });
      }
      environment = {
        ...(profile ? applySessionProfile(current, profile) : current),
        workspace: { ...current.workspace, roots },
      };
    }
    const root = environment.workspace.roots[0];
    const alias = environment.workspace.alias;
    const actorId = await this.hub.createAndFocus({
      harnessSpec: { type: "template", name },
      protocol: choice?.protocol ?? this.defaultProtocol,
      traits: choice ? [...choice.traits] : this.defaultTraits,
      mounts: environment.environment.kind === "local" && root && alias
        ? [{ virtual_path: alias, host_path: root.path, mode: root.mode }]
        : [],
      environment,
      grants: environment.environment.kind === "managed_container" ? autoWorkspaceGrants(choice?.grants ?? this.grants) : (choice?.grants ?? this.grants),
    });
    this.ui = {
      ...this.ui,
      view: "session",
      scrollOffset: 0,
    };
    this.notify();
    return actorId;
  }

  async switchSession(actorId: string): Promise<void> {
    await this.hub.openOrFocus(actorId);
    this.ui = {
      ...this.ui,
      view: "session",
      scrollOffset: 0,
    };
    this.notify();
  }

  render(cols: number, rows: number, mouse = true): string {
    if (this.ui.view === "marketplace" && this.marketplace) {
      return this.marketplace.render(cols, rows, this.ui.theme);
    }
    const active = this.hub.getActive();
    if (!active) return this.ui.notice ?? "Initializing Duya...";
    const projection = active.store.getSnapshot();
    const sessions = this.hub.getSummaries();
    // The agent declares what "running" means; the host only renders it.
    const activeRunning = active.store.activity?.() === "running";
    if (this.ui.view === "sessions") {
      return renderSessionsView({
        projection,
        running: activeRunning,
        sessions: this.getSessionOverview().sessions,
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
        running: activeRunning,
        sessions,
        keybindings: this.keybindings,
        hasMarketplace: Boolean(this.marketplace),
        mouse,
        profiles: [...this.models.getProfiles()],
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
        running: activeRunning,
        sessions,
        models: this.models.getModels(),
        modelServiceBadges: this.modelServiceBadges,
        selectedModelIdx: this.ui.selectedModelIdx,
        activeProfile: this.sessionValue(this.hub.getActive(), "model-profile") ?? "default",
        filter: this.ui.modelFilter,
        scope: this.ui.modelScope,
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
        running: activeRunning,
        sessions,
        providers: this.models.getProviders(),
        accounts: this.models.getAccounts(),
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
      running: activeRunning,
      sessions,
      input: this.ui.input,
      scrollOffset: this.ui.scrollOffset,
      rawMode: this.ui.rawMode,
      theme: this.ui.theme,
      notice: this.ui.notice,
      cols,
      rows,
    });
  }

  private getSessionCommands(projection: import("@duya/plugin/session").SessionProjection): AgentCommandDescriptor[] {
    const installed = projection.protocol ? this.agentClientCommands.get(projection.protocol) ?? [] : [];
    // Before a fresh actor publishes a catalog, the installed manifest is
    // the only source. Once published, the actor owns its commands; keep
    // manifest-bound client actions, but don't resurrect withdrawn commands.
    if (!projection.entries.some(entry => entry.kind === AGENT_COMMANDS_ENTRY)) return [...installed];
    const clientActions = installed.filter(command => command.clientAction);
    const commands = readAgentCommands(projection.entries).filter(command =>
      !command.clientAction && !clientActions.some(candidate => candidate.name === command.name));
    return [...clientActions, ...commands];
  }

  /** Sends an agent command through the shared `common.commands` protocol. */
  private async dispatchAgentCommand(session: OpenSessionHandle, name: string, argument: string): Promise<void> {
    const commands = this.getSessionCommands(session.store.getSnapshot());
    await session.send(buildAgentCommandMessage(commands, name, argument));
  }

  private sessionResources(session: OpenSessionHandle, includeDisabled = false) {
    const list = this.listComposerResources;
    if (!list) return undefined;
    return async (prefix: string) => {
      if (prefix !== "/ext/mcp/") return list(prefix);
      const [rows, snapshot] = await Promise.all([list(prefix), session.readGrantPolicies?.()]);
      const access = this.resolveSessionCapability?.(session.protocol, "app-access");
      const blocked = new Set<string>(includeDisabled ? [] : JSON.parse(access?.read?.(session.store.getSnapshot()) ?? "[]"));
      return rows.filter(({ resource }) => {
        if (blocked.has(resource.split("/")[3] ?? "")) return false;
        return !snapshot || hasSessionCallGrant(snapshot.grants, resource);
      });
    };
  }

  private searchMentions() {
    this.mentionSearch?.abort.abort();
    this.mentionSearch=undefined;
    const active=this.hub.getActive();
    const extension=this.resolveComposerInput?.(active?.protocol??null);
    const trigger=detectComposerTrigger(this.editor.text,this.editor.cursor);
    if(!active||!extension||trigger?.kind!=="mention"||this.slashDismissed) return;
    const actorId=active.actorId;
    const search={actorId,key:JSON.stringify(trigger),items:[] as readonly MentionCandidate[],abort:new AbortController()};
    this.mentionSearch=search;
    const sources=extension.sources({actorId,workspace:this.mentionClient,
      listResources:this.sessionResources(active),
    });
    void Promise.allSettled(sources.map(source=>Promise.resolve().then(()=>source.search(trigger.query,search.abort.signal)))).then(results=>{
      if(search.abort.signal.aborted||this.hub.getActive()?.actorId!==actorId) return;
      const chosen=new Map<string,MentionCandidate>();
      for(const result of results)if(result.status==="fulfilled")for(const item of result.value)chosen.set(JSON.stringify(item.target),item);
      search.items=[...chosen.values()].slice(0,24);this.notify();
    });
  }

  private editMentions(oldText:string,start:number,end:number) {
    const owner=this.hub.getActive()?.actorId;
    this.mentions=owner===this.mentionOwner
      ? adaptMentionEdit({text:oldText,mentions:this.mentions},this.editor.text,{start,end}).mentions : [];
    this.mentionOwner=owner;
  }

  getSlashMenu(): { items: readonly SlashMenuItem[]; selected: number; path: readonly string[] } | undefined {
    if (this.ui.view !== "session" || this.slashDismissed) return undefined;
    const active = this.hub.getActive();
    const search=this.mentionSearch;
    const trigger=detectComposerTrigger(this.editor.text,this.editor.cursor);
    if(search&&search.actorId===active?.actorId&&search.key===JSON.stringify(trigger)) {
      return {items:search.items.map((mention,index)=>({id:`mention:${index}`,description:mention.detail??mention.source??"",
        mention})),selected:this.slashIndex,path:[]};
    }
    const items = this.slashPath.length
      ? this.slashPath[this.slashPath.length - 1]?.children
      : matchSlashCommands(this.editor.text, active ? this.getSessionCommands(active.store.getSnapshot()) : [],this.getPluginCommands?.());
    return items && { items, selected: this.slashIndex, path: this.slashPath.map((item) => item.id) };
  }

  async chooseSlashCommand(id: string, completeOnly = false): Promise<void> {
    const item = this.getSlashMenu()?.items.find((command) => command.id === id);
    if (!item) return;
    if(item.mention) {
      const trigger=detectComposerTrigger(this.editor.text,this.editor.cursor);
      if(trigger?.kind!=="mention")return;
      const owner=this.hub.getActive()?.actorId;
      try {
        const next=insertMention({text:this.editor.text,mentions:owner===this.mentionOwner?this.mentions:[]},
          trigger.start,trigger.end,item.mention);
        this.mentions=next.mentions;this.mentionOwner=owner;
        this.editor.text=next.text;this.editor.cursor=trigger.start+item.mention.label.length+2;
        this.updateInput(true);
      } catch (error) {this.showNotice(error instanceof Error?error.message:"Invalid reference");}
      return;
    }
    if (item.children) {
      this.slashPath = [...this.slashPath, item];
      this.slashIndex = 0;
      this.notify();
      return;
    }
    if (completeOnly || item.required) {
      this.mentions=[];
      this.editor.text = item.value ?? (item.argument ? `/${item.id} ` : `/${item.id}`);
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

  getAutoReviewScreen() { return this.reviewScreen; }

  private async resolveAutoApproval(approve: boolean): Promise<void> {
    const view = this.reviewScreen;
    const pending = view?.pending;
    const result = view?.result;
    if (!pending || !result || !this.autoReview || !view) return;
    if (this.hub.getActive()?.actorId !== pending.actorId) throw new Error("The active auto session changed. Review again.");
    delete view.pending;
    await this.autoReview.respond(pending.trapId, approve ? "approve" : "deny", result.id, result.digest);
    if (!approve) { this.showNotice("Auto patch approval declined."); return; }
    this.reviewScreen = undefined;
    this.ui = { ...this.ui, view: "session" };
    this.showNotice("Applied the approved patch to the source worktree and cleaned up the auto workspace.");
  }

  private async handleAutoCommand(argument: string): Promise<void> {
    const actions = this.autoReview;
    if (!actions) throw new Error("Auto review is available only in the local CLI host.");
    if (this.reviewScreen?.pending) await this.resolveAutoApproval(false);
    const [verb = "list", explicit, confirm, ...extra] = argument.trim().split(/\s+/).filter(Boolean);
    const current = this.currentEnvironment().environment;
    const id = explicit ?? (current.kind === "managed_container" ? current.id : undefined);
    if (verb === "list" && !explicit) {
      const entries = await actions.list();
      this.reviewScreen = {
        lines: entries.length ? entries.map(item => safeReviewText(`${item.id}  ${item.base_head?.slice(0, 12) ?? "no baseline"}  ${item.repository ?? "(discard only)"}`))
          : ["No registered auto workspaces."], offset: 0,
      };
    } else if (id && !confirm && (verb === "review" || verb === "apply")) {
      const same = this.reviewScreen?.result?.id === id ? this.reviewScreen.result : undefined;
      const result = verb === "apply" && same ? same : await actions.inspect(id);
      const lines = result.diff ? safeReviewText(result.summary + "\n" + result.diff).split("\n") : ["No changes."];
      this.reviewScreen = { result, lines, offset: verb === "apply" && same ? this.reviewScreen?.offset ?? 0 : 0 };
      this.ui = { ...this.ui, view: "auto-review" };
      if (verb === "apply") {
        if (!same) { this.showNotice("Review the exact patch, then press a to request approval."); return; }
        if (current.kind !== "managed_container" || current.id !== id) throw new Error("Switch to the session for this auto workspace before applying.");
        if (!result.diff) throw new Error("This auto workspace has no changes.");
        const actorId = this.hub.getActive()!.actorId;
        const trapId = await actions.prepare(actorId, id, result.digest);
        this.reviewScreen.pending = { trapId, actorId };
      }
    } else if (id && verb === "patch" && !confirm) {
      this.showNotice(safeReviewText(`Patch exported to ${await actions.patch(id)}`));
      return;
    } else if (id && verb === "discard" && explicit && confirm === "CONFIRM" && !extra.length) {
      await actions.discard(id);
      this.reviewScreen = undefined;
      this.ui = { ...this.ui, view: "session" };
      this.showNotice(`Discarded ${id}.`);
      return;
    } else {
      throw new Error("Usage: /auto [list|review [id]|apply [id]|patch [id]|discard <id> CONFIRM]");
    }
    this.ui = { ...this.ui, view: "auto-review" };
    this.notify();
  }

  async handleInputLine(rawLine: string,mentions:readonly MentionBinding[]=[]): Promise<void> {
    const input=trimMentionDraft({text:rawLine,mentions});
    const trimmed = input.text;
    if (!trimmed) return;
    const session = this.hub.getActive();
    if (!session) return;

    this.ui = { ...this.ui, notice: null };

    const slash = input.mentions.length?undefined:resolveSlashCommand(trimmed,this.getSessionCommands(session.store.getSnapshot()),this.getPluginCommands?.());
    if (slash?.command.owner === "plugin") {
      try {
        if(slash.command.required&&!slash.argument)throw new Error(`Expected ${slash.command.argument}`);
        await slash.command.pluginCommand?.run?.({actorId:session.actorId,protocol:session.protocol,
          argument:slash.argument,showNotice:message=>this.showNotice(message)});
      } catch(error){this.showNotice(error instanceof Error?error.message:"Plugin command failed");}
      return;
    }
    if (slash?.command.owner === "agent") {
      try {
        const command = slash.command.agentCommand;
        if (command?.clientAction) {
          if (!this.runAgentClientAction) throw new Error(`/${command.name} is unavailable in this client`);
          const argument = slash.argument.trim();
          validateCommandArgument(command, argument);
          this.showNotice(await this.runAgentClientAction(command.clientAction, session, argument));
        } else {
          await this.dispatchAgentCommand(session, slash.command.id, slash.argument);
          this.showNotice(`/${slash.command.id} queued`);
        }
      } catch (err) {
        this.showNotice(err instanceof Error ? err.message : "Agent command failed");
      }
      return;
    }
    if (!input.mentions.length && /^\/[a-z][a-z0-9_.:-]*(?:[ \t]|$)/u.test(trimmed) && !slash) {
      this.showNotice(`Unknown command or invalid arguments: ${trimmed.split(/\s/)[0]}`);
      return;
    }
    const command = slash?.command.id;
    if (command === "auto" || (this.reviewScreen?.pending && (command === "approve" || command === "deny"))) {
      if (this.reviewBusy) return;
      this.reviewBusy = true;
      try {
        if (command === "auto") await this.handleAutoCommand(slash!.argument);
        else await this.resolveAutoApproval(command === "approve");
      } catch (err) {
        this.showNotice(err instanceof Error ? err.message : "Auto review failed.");
      } finally { this.reviewBusy = false; }
      return;
    }
    if (command === "marketplace") {
      await this.openMarketplace(slash?.argument);
      return;
    }
    if (command === "apps") {
      const capability = this.resolveSessionCapability?.(session.protocol, "app-access");
      const extension = this.resolveComposerInput?.(session.protocol);
      const source = extension?.sources({ actorId: session.actorId, workspace: this.mentionClient,
        listResources: this.sessionResources(session, true) }).find(row => row.id === "coding.mcp");
      if (!source || !capability?.run) { this.showNotice("App access is unavailable in this session."); return; }
      try {
        const items = await source.search("", new AbortController().signal);
        const blocked = new Set<string>(JSON.parse(capability.read?.(session.store.getSnapshot()) ?? "[]"));
        const arg = slash?.argument?.trim();
        if (!arg) {
          this.showNotice(items.map(row => row.label + (blocked.has(row.target.id) ? " (off)" : " (on)")).join(", ")
            || "No apps mounted. Connect an account in Desktop on this Kernel.");
          return;
        }
        const match = /^(.+)\s+(on|off)$/i.exec(arg);
        const name = match?.[1]?.toLowerCase();
        const matches = items.filter(row => name && [row.label, row.label.split(" · ")[0], row.target.id, row.target.id.slice(-6)]
          .some(value => value?.toLowerCase() === name));
        if (!match || matches.length !== 1) { this.showNotice("Use /apps <name or account suffix> on|off. List accounts with /apps."); return; }
        const item = matches[0]!;
        await capability.run(session, item.target.id + " " + match[2]!.toLowerCase());
        this.showNotice("Requested " + match[2] + " for " + item.label);
      } catch { this.showNotice("Unable to read or change app access."); }
      return;
    }
    if (command === "jobs") {
      await this.showBashJobs(session);
      return;
    }
    if (command === "quit") {
      this.onExit?.();
      return;
    }
    if (command === "sessions") {
      const summaries = await this.refreshSessions();
      this.selectOverviewHarness(this.harnessFor(summaries.find(item => item.actorId === session.actorId))?.name ?? null);
      return;
    }
    if (command === "settings") {
      this.models.refreshProfiles();
      this.ui = { ...this.ui, view: this.ui.view === "settings" ? "session" : "settings" };
      this.notify();
      return;
    }
    if (slash && command === "login" && (slash.argument.trim() === "register" || slash.argument.trim().startsWith("register "))) {
      const arg = slash.argument.trim().slice("register".length).trim();
      if (!arg) {
        await this.loadModels("", "all");
        this.ui = { ...this.ui, view: "models", modelScope: "all", modelFilter: "", selectedModelIdx: 0, notice: "Use /login register <provider>:<model> to save a named profile." };
        this.notify();
        return;
      }
      const [specArg, profileId] = arg.split(/\s+/, 2);
      const colonIdx = specArg!.indexOf(":");
      if (colonIdx <= 0 || colonIdx === specArg!.length - 1) {
        this.showNotice("Usage: /login register <providerId>:<modelId> [profileId]");
        return;
      }
      await this.registerModel(specArg!.slice(0, colonIdx), specArg!.slice(colonIdx + 1), profileId);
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
      const provider = this.models.registry.listProviders().find((p) => p.id === providerId);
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
        const accounts = await this.models.registry.listAccounts();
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
          notice: "Use /login register <provider>:<model> to save a named profile.",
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
      if (arg === "effort" || arg.startsWith("effort ")) {
        const effort = this.getSessionCommands(session.store.getSnapshot()).find((item) => item.name === "effort");
        if (!effort) {
          this.showNotice("Reasoning effort is not available for this agent");
          return;
        }
        const value = arg.slice("effort".length).trim();
        try {
          validateCommandArgument(effort, value);
          await this.dispatchAgentCommand(session, "effort", value);
          this.showNotice(value ? `Reasoning effort set to ${value}` : "Reasoning effort requested");
        } catch (err) {
          this.showNotice(err instanceof Error ? err.message : "Unable to set reasoning effort");
        }
        return;
      }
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
        const needle = filter.toLowerCase();
        const byProfile = list.find(m => m.profileId?.toLowerCase() === needle);
        const byModel = list.filter(m => !m.profileIssue &&
          (`${m.providerId}:${m.modelId}`.toLowerCase() === needle || m.modelId.toLowerCase() === needle));
        const exact = byProfile ?? (byModel.length === 1 ? byModel[0] : undefined);
        if (exact) {
          await this.selectModel(exact);
          return;
        }
      }
      const activeProfile = this.sessionValue(session, "model-profile") ?? "default";
      const activeIdx = list.findIndex(m => m.profileId === activeProfile);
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
    if (command === "root") {
      const directory = slash?.argument.trim();
      if (!directory) {
        this.showNotice("Usage: /root <directory> (for new sessions)");
        return;
      }
      const current = this.currentEnvironment();
      const root = path.resolve(current.workspace.cwd ?? current.workspace.roots[0]?.path ?? this.cwd, directory);
      const roots = this.extraRoots.get(current.environment.id) ?? new Set<string>();
      roots.add(root);
      this.extraRoots.set(current.environment.id, roots);
      this.showNotice(`Added workspace root for new sessions: ${root}`);
      return;
    }
    if (command === "new") {
      try {
        const argument = slash?.argument.trim();
        const active = this.hub.getSummaries().find(item => item.actorId === session.actorId);
        const overviewChoice = this.ui.view === "sessions" ? this.sessionHarnessFilter : null;
        const choice = this.harnessChoices.find(item => item.name === overviewChoice) ?? this.harnessFor(active);
        const hostConfirmed = argument === "host CONFIRM";
        if (argument === "host" || (!argument && this.currentEnvironment().profile === "host")) {
          this.showNotice(`${HOST_PROFILE_NOTICE} Type /new host CONFIRM to continue.`);
          return;
        }
        if (hostConfirmed && this.currentEnvironment().environment.kind !== "local") {
          throw new Error("Host profile requires a local environment. Open a local session first.");
        }
        const profile = hostConfirmed ? "host" : argument ? parseNewSessionProfile(argument) : undefined;
        const id = await this.createAndSwitchSession(profile, choice);
        this.showNotice(this.currentEnvironment().profile === "host"
          ? HOST_PROFILE_NOTICE
          : profile === "auto" ? "Auto session created from committed HEAD in an isolated workspace."
          : profile === "dev" ? "Dev session created. Network access is limited to approved package registries."
            : `Created session ${id.slice(0, 12)}`);
      } catch (error) {
        this.showNotice(error instanceof Error ? error.message : String(error));
      }
      return;
    }
    if (slash && command === "switch") {
      const target = slash.argument;
      if (!target) {
        this.showNotice("Usage: /switch <session ID>");
        return;
      }
      const summaries = await this.refreshSessions();
      // A completed child may no longer be in the paged global session list.
      const ids = new Set([
        ...summaries.map(summary => summary.actorId),
        ...Object.keys(session.store.getSnapshot().actorTree?.nodes ?? {}),
      ]);
      const prefixMatches = [...ids].filter(id => id.startsWith(target));
      const actorId = ids.has(target) ? target : prefixMatches.length === 1 ? prefixMatches[0] : undefined;
      if (!actorId) {
        this.showNotice(prefixMatches.length > 1
          ? `More than one session matches "${target}". Use the full Actor ID.`
          : `No session matching "${target}"`);
        return;
      }
      await this.switchSession(actorId);
      this.ui = { ...this.ui, notice: `Switched to ${actorId.slice(0, 12)}` };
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
    if (slash && command === "answer") {
      const question = session.store.pendingInteractions?.().find((request) => request.background);
      if (!question) { this.showNotice("No background question to answer."); return; }
      try {
        const reply = slash.argument.trim();
        const dismiss = reply === "--dismiss";
        const value = dismiss ? null : this.formatInteractionResponse(question, reply);
        await session.respondInteraction(question.id, value, dismiss);
        this.showNotice(dismiss ? "Background question dismissed" : "Background answer sent");
      } catch (error) {
        this.showNotice(error instanceof Error ? error.message : "Could not answer the background question");
      }
      return;
    }
    if (command === "cancel") {
      const pending = session.store.pendingInteractions?.().find((request) => !request.background);
      if (pending) {
        await session.respondInteraction(pending.id, {}, true);
        this.ui = { ...this.ui, notice: "Interaction cancelled" };
        this.notify();
        return;
      }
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

    const encode=(actor:OpenSessionHandle,steer=false)=>{
      const extension=this.resolveComposerInput?.(actor.protocol);
      if(!extension) {
        throw new Error(
          `No composer input contribution for protocol "${actor.protocol ?? "(none)"}". ` +
          "This agent does not declare a TUI extension that registers one.",
        );
      }
      return extension.encode(input,{
        steer,
        ...(steer ? { expectedTurnId: actor.store.currentTurnId?.() ?? undefined } : {}),
      });
    };
    const continueInNewSession = async (prevStatus: ActorStatus) => {
      if(input.mentions.length){this.showNotice("Open a new session and select references again.");return;}
      if (this.currentEnvironment().profile === "host") {
        this.showNotice(`${HOST_PROFILE_NOTICE} Type /new host CONFIRM to start a new session.`);
        return;
      }
      const nextId = await this.createAndSwitchSession();
      const nextSession = this.hub.getActive();
      if (nextSession) {
        await nextSession.send(encode(nextSession));
      }
      this.ui = {
        ...this.ui,
        notice: `Previous session ${prevStatus.toLowerCase()}; continued in ${nextId.slice(0, 12)}`,
      };
    };

    const snap = session.store.getSnapshot();
    const pending = session.store.pendingInteractions?.().find((request) => !request.background);
    if (isTerminalActorStatus(snap.status)) {
      await continueInNewSession(snap.status);
    } else if (pending) {
      try {
        const handled = await this.runHostInteraction?.(session, pending, trimmed);
        const value = handled ? handled.value : this.formatInteractionResponse(pending, trimmed);
        await session.respondInteraction(pending.id, value, handled?.cancelled);
        this.ui = { ...this.ui, notice: handled?.notice ?? "Response sent" };
      } catch (err) {
        this.showNotice(err instanceof Error ? err.message : "The requested host action failed.");
      }
    } else if (hasActiveTurn(session)) {
      try {
        await session.steer(encode(session,true));
        this.ui = { ...this.ui, notice: "Steer queued" };
      } catch (err) {
        if (!isTerminalActorError(err)) throw err;
        await continueInNewSession("TERMINATED");
      }
    } else {
      try {
        await session.send(encode(session));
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
    this.searchMentions();
    this.notify();
  }

  private resetInput(): void {
    this.editor.text = "";
    this.editor.cursor = 0;
    this.mentions=[];
    this.mentionOwner=undefined;
    this.ui = { ...this.ui, scrollOffset: 0 };
    this.updateInput();
  }

  private updateModelSearch(filter: string): void {
    const list = this.models.filterLoadedModels(filter);
    const active = this.hub.getActive();
    const profile = this.sessionValue(active, "model-profile") ?? "default";
    const selectedModelIdx = Math.max(0, list.findIndex(model => model.profileId === profile));
    this.ui = { ...this.ui, modelFilter: filter, selectedModelIdx, notice: null };
    this.notify();
  }

  private async openMarketplace(query?: string): Promise<void> {
    if (!this.marketplace) {
      this.showNotice("The local plug-in marketplace is unavailable on this host.");
      return;
    }
    this.marketplaceReturnView = this.ui.view === "settings" ? "settings" : "session";
    this.ui = { ...this.ui, view: "marketplace" };
    // A slow catalog should not stop the terminal accepting Escape.
    void this.marketplace.open(query);
  }

  insertText(text: string): void {
    if (this.ui.view === "marketplace") {
      this.marketplace?.insertText(text);
      return;
    }
    if (this.ui.view === "models") {
      this.updateModelSearch((this.ui.modelFilter + text.replace(/[\u0000-\u001f\u007f]/g, " ")).slice(0, 200));
      return;
    }
    if (this.ui.view !== "session") return;
    const old=this.editor.text;
    const start=this.editor.cursor;
    this.editor.insert(text);
    this.editMentions(old,start,start);
    this.updateInput();
  }

  moveCursor(offset: number): void {
    if (this.ui.view !== "session") return;
    this.editor.cursor = Math.max(0, Math.min(this.editor.text.length, offset));
    this.notify();
  }

  private async showBashJobs(session: OpenSessionHandle): Promise<void> {
    const jobs = this.sessionJobs(session);
    if (!jobs) {
      this.showNotice("This Harness does not report background jobs.");
      return;
    }
    if (!jobs.length) {
      this.showNotice("No Bash jobs recorded in this session.");
      return;
    }
    const recent = await Promise.all(jobs.slice(0, 3).map(async (job) => {
      let current: { status: string; detached: boolean | undefined } = job;
      let stale = !session.processJobs && job.status === "running";
      if (session.processJobs && job.status === "running") {
        try {
          current = await session.processJobs.read(job.jobId);
        } catch {
          stale = true;
        }
      }
      const label = job.jobId.replace(/[^a-zA-Z0-9_-]/g, "").slice(-10) || "job";
      const background = current.detached && current.status === "running" ? " (background)" : "";
      return `${label}: ${current.status}${background}${stale ? " (last known)" : ""}`;
    }));
    if (this.hub.getActive() === session) {
      this.showNotice(`Bash jobs: ${recent.join(" · ")}${jobs.length > recent.length ? " · latest 3" : ""}`);
    }
  }

  private async detachForegroundBash(): Promise<void> {
    const session = this.hub.getActive();
    if (!session) return;
    const jobs = this.sessionJobs(session);
    if (!jobs) {
      this.showNotice("This Harness does not report background jobs.");
      return;
    }
    const foreground = jobs.find((job) => job.status === "running" && job.detached === false);
    if (!foreground) return;
    const processJobs = session.processJobs;
    if (!processJobs) {
      this.showNotice("This host cannot send Bash to the background. Use /jobs for the last known state.");
      return;
    }
    const notice = (message: string) => {
      if (this.hub.getActive() === session) this.showNotice(message);
    };
    try {
      const snapshot = await processJobs.read(foreground.jobId);
      if (snapshot.status !== "running") {
        notice("Bash is no longer running. Use /jobs to check its result.");
        return;
      }
      if (snapshot.detached) {
        notice("Bash is already in the background. Use /jobs to check it.");
        return;
      }
      await processJobs.detach(foreground.jobId);
      notice("Bash moved to the background. Use /jobs to check it.");
    } catch {
      // The process can exit between the lookup and the detach request.
      notice("Could not move Bash to the background. Use /jobs to check its state.");
    }
  }

  async handleKey(key: TuiKeyEvent): Promise<void> {
    const action = matchKeyAction(key, this.keybindings);

    if (action === "quit") {
      this.onExit?.();
      return;
    }
    if (this.ui.view === "marketplace" && this.marketplace) {
      if (await this.marketplace.handleKey(key)) {
        this.ui = { ...this.ui, view: this.marketplaceReturnView };
        this.notify();
      }
      return;
    }
    if (this.ui.view === "auto-review" && this.reviewScreen) {
      if (this.reviewBusy) return;
      const review = this.reviewScreen;
      if (key.name === "escape") {
        if (review.pending) await this.handleInputLine("/deny");
        this.reviewScreen = undefined;
        this.ui = { ...this.ui, view: "session" };
      } else if (review.pending && (key.sequence === "y" || key.sequence === "n")) {
        await this.handleInputLine(key.sequence === "y" ? "/approve" : "/deny");
      } else if (!review.pending && review.result && key.sequence === "a") {
        await this.handleInputLine(`/auto apply ${review.result.id}`);
      } else if (!review.pending && review.result && key.sequence === "p") {
        await this.handleInputLine(`/auto patch ${review.result.id}`);
      } else {
        const step = { up: -1, down: 1, pageup: -15, pagedown: 15 }[key.name ?? ""] ?? 0;
        review.offset = Math.max(0, Math.min(review.lines.length - 1, review.offset + step));
      }
      this.notify();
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

    if (this.ui.view === "session" && key.ctrl && key.name === "l" && !key.meta) {
      await this.handleInputLine("/model");
      return;
    }

    if (this.ui.view === "session" && key.name === "left" && !key.ctrl && !key.meta &&
        !key.shift && this.editor.text.length === 0 && this.harnessChoices.length > 0) {
      await this.handleInputLine("/sessions");
      return;
    }

    if (this.ui.view === "sessions") {
      if (action === "cancel" || key.name === "escape") {
        this.ui = { ...this.ui, view: "session" };
        this.notify();
        return;
      }
      if (key.name === "left" || key.name === "right") {
        const { tabs, current } = this.getSessionOverview();
        const step = key.name === "left" ? -1 : 1;
        const index = (tabs.indexOf(current) + step + tabs.length) % tabs.length;
        this.selectOverviewHarness(tabs[index] ?? null);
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
            Math.max(0, this.getSessionOverview().sessions.length - 1),
            this.ui.selectedSessionIdx + 1,
          ),
        };
        this.notify();
        return;
      }
      if (key.name === "return" || key.name === "enter") {
        const chosen = this.getSessionOverview().sessions[this.ui.selectedSessionIdx];
        if (chosen) await this.switchSession(chosen.actorId);
        return;
      }
      if (key.sequence === "n") {
        await this.handleInputLine("/new");
        return;
      }
      return;
    }

    if (this.ui.view === "settings") {
      if (key.sequence === "p" && !key.ctrl && !key.meta) {
        await this.openMarketplace();
        return;
      }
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
      if (key.name === "up" || key.name === "down") {
        const delta = key.name === "up" ? -1 : 1;
        this.ui = { ...this.ui, selectedModelIdx: Math.max(0, Math.min(
          this.models.getModels().length - 1, this.ui.selectedModelIdx + delta)) };
        this.notify();
        return;
      }
      if (key.name === "return" || key.name === "enter") {
        const chosen = this.models.getModels()[this.ui.selectedModelIdx];
        if (chosen) await this.selectModel(chosen);
        return;
      }
      const query = this.ui.modelFilter;
      const filter = key.name === "backspace" || key.name === "delete" ? Array.from(query).slice(0, -1).join("")
        : key.ctrl && key.name === "u" ? ""
          : !key.ctrl && !key.meta && key.sequence && /^[^\u0000-\u001f\u007f]+$/u.test(key.sequence)
            ? (query + key.sequence).slice(0, 200) : query;
      if (filter !== query) this.updateModelSearch(filter);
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
            Math.max(0, this.models.getProviders().length - 1),
            this.ui.selectedProviderIdx + 1,
          ),
        };
        this.notify();
        return;
      }
      if (key.name === "return" || key.name === "enter") {
        const chosen = this.models.getProviders()[this.ui.selectedProviderIdx];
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
        const chosen = this.models.getProviders()[this.ui.selectedProviderIdx];
        const acc = chosen ? this.models.getAccounts().find((a) => a.providerId === chosen.id) : undefined;
        if (acc) await this.logoutAccount(acc.accountId);
        else this.showNotice("Selected provider has no stored account");
        return;
      }
      return;
    }

    if (action === "detach-bash") {
      await this.detachForegroundBash();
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

    const snap = this.hub.getActive()?.store.getSnapshot();

    const activeSession = this.hub.getActive();

    if (
      snap &&
      snap.pendingTraps.length > 0 &&
      this.ui.input.length === 0 &&
      (key.sequence === "y" || key.sequence === "n")
    ) {
      await this.handleInputLine(key.sequence === "y" ? "/approve" : "/deny");
      return;
    }

    if (
      (action === "cancel" || key.name === "escape") &&
      snap &&
      hasActiveTurn(activeSession)
    ) {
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
      const mentions=this.hub.getActive()?.actorId===this.mentionOwner?this.mentions:[];
      this.resetInput();
      await this.handleInputLine(line,mentions);
      return;
    }

    if (key.name === "backspace" || key.name === "delete") {
      const old=this.editor.text;const cursor=this.editor.cursor;
      this.editor.remove(key.name === "backspace" ? -1 : 1);
      const start=this.editor.cursor;
      this.editMentions(old,start,key.name==="backspace"?cursor:start+old.length-this.editor.text.length);
      this.updateInput();
      return;
    }
    if (key.name === "left" || key.name === "right") {
      this.editor.move(key.name === "left" ? -1 : 1);
      this.searchMentions();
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
    this.marketplace?.close();
    this.mentionSearch?.abort.abort();
    this.disposed = true;
    this.updateModelStatusPolling();
    this.unsubHub();
    await this.hub.dispose();
  }
}
