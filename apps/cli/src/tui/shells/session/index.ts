import type { TuiExtension, TuiShellContext, TuiShellInstance } from "../../extensions/types.js";
import { legacyLines } from "../../rendering/legacy-lines.js";
import { TuiController } from "./controller.js";
import { ProtocolShellHost } from "./protocol-host.js";
import { SessionShell } from "./session-shell.js";

export const SESSION_SHELL_ID = "builtin.session";

/**
 * The conversation trait that the built-in session shell renders natively.
 *
 * A harness that composes this trait gets the host's session shell; one that
 * ships its own protocol extension gets that extension instead. Routing is
 * decided by declared traits, never by a hardcoded agent protocol id.
 */
const CONVERSATION_TRAIT_ID = "duya.conversation/v1";

function shouldUseProtocolHost(
  ctx: TuiShellContext,
  protocol: string | null,
  traits: ReadonlyArray<string>,
): boolean {
  if (!ctx.protocolHost) return false;
  if (!protocol) return false;
  const exactOrFallback = ctx.registry.resolveProtocolExtension(protocol, traits);
  if (!exactOrFallback) return false;
  if (exactOrFallback.protocol === protocol && protocol !== CONVERSATION_TRAIT_ID) {
    return true;
  }
  // Traits may be registered by the extension rather than present on the actor.
  const resolvedTraits = ctx.registry.resolveTraits(protocol, traits);
  const isConversationCapable =
    protocol === CONVERSATION_TRAIT_ID || resolvedTraits.includes(CONVERSATION_TRAIT_ID);
  return !isConversationCapable;
}

function createSessionShellInstance(ctx: TuiShellContext): TuiShellInstance {
  let controller!: TuiController;
  controller = new TuiController({
    sessions: ctx.sessions,
    listComposerResources:ctx.listComposerResources,
    getPluginCommands:()=>ctx.registry.getCommands(),
    resolveComposerInput: protocol=>ctx.registry.resolveComposerInput(protocol),
    resolveSessionCapability: (protocol, id) => ctx.registry.resolveSessionCapability(protocol, id),
    harnessName: ctx.defaultHarnessName ?? "",
    defaultProtocol: ctx.defaultProtocol ?? null,
    defaultTraits: ctx.defaultTraits ? [...ctx.defaultTraits] : [],
    cwd: ctx.cwd,
    environment: ctx.environment,
    startNewSession: ctx.startNewSession,
    grants: ctx.grants,
    harnessChoices: ctx.harnessChoices,
    agentClientCommands: ctx.agentClientCommands,
    runAgentClientAction: ctx.runAgentClientAction,
    runHostInteraction: ctx.runHostInteraction,
    provisionAutoWorkspace: ctx.provisionAutoWorkspace,
    autoReview: ctx.autoReview,
    marketplace: ctx.marketplace,
    profiles: [...ctx.modelProfiles],
    registry: ctx.modelRegistry,
    mountModelProfile: ctx.mountModelProfile,
    readModelServiceStatus: ctx.readModelServiceStatus,
    theme: ctx.theme,
    formatInteractionResponse: (req, rawInput) => {
      const snap = controller.getActiveSession()?.store.getSnapshot();
      return ctx.registry.resolveInteractionResponse(
        req,
        snap?.protocol ?? ctx.defaultProtocol ?? null,
        snap?.traits ?? ctx.defaultTraits ?? [],
        rawInput,
      );
    },
    onExit: ctx.onExit,
  });

  const shell = new SessionShell(
    controller,
    ctx.onInvalidate,
    { cwd: ctx.cwd, home: ctx.home, hyperlinks: ctx.capabilities.hyperlinks },
    ctx.registry,
    ctx.markdownBinding,
  );
  const protocolMarkdown = ctx.registry.resolveMarkdownService({
    bindingId: ctx.markdownBinding,
    onInvalidate: ctx.onInvalidate,
  });

  let activeProtocolHost: ProtocolShellHost | null = null;
  let activeProtocolActorId: string | null = null;
  let unsubProtocolHost: (() => void) | undefined;
  let syncSeq = 0;

  const disposeProtocolHost = async () => {
    unsubProtocolHost?.();
    unsubProtocolHost = undefined;
    activeProtocolActorId = null;
    const prev = activeProtocolHost;
    activeProtocolHost = null;
    await prev?.dispose();
  };

  const syncProtocolHost = async () => {
    const req = ++syncSeq;
    const active = controller.getActiveSession();
    if (!active || !ctx.protocolHost) {
      await disposeProtocolHost();
      return;
    }
    const snap = active.store.getSnapshot();
    const useProto = shouldUseProtocolHost(ctx, snap.protocol, snap.traits);
    if (!useProto) {
      await disposeProtocolHost();
      return;
    }
    if (activeProtocolHost && activeProtocolActorId === active.actorId) {
      return;
    }
    await disposeProtocolHost();
    if (req !== syncSeq) return;
    const ext = ctx.registry.resolveProtocolExtension(snap.protocol, snap.traits);
    if (!ext) return;

    const hostInstance = new ProtocolShellHost({
      actorId: active.actorId,
      protocol: snap.protocol,
      traits: snap.traits,
      extension: ext,
      host: ctx.protocolHost,
      registry: ctx.registry,
      markdown: protocolMarkdown,
      cwd: ctx.cwd,
      home: ctx.home,
      capabilities: ctx.capabilities,
      theme: controller.getUiState().theme,
      onInvalidate: ctx.onInvalidate,
      onExit: ctx.onExit,
      onHostCommand: async input => {
        await controller.handleInputLine(input);
        const { notice, view } = controller.getUiState();
        if (view === "session" && notice) activeProtocolHost?.showNotice(notice);
      },
      onOpenSessions: () => controller.handleInputLine("/sessions"),
      onOpenSettings: () => controller.handleInputLine("/settings"),
    });
    activeProtocolHost = hostInstance;
    hostInstance.setAppearance(controller.getUiState().theme, controller.getUiState().rawMode);
    activeProtocolActorId = active.actorId;
    unsubProtocolHost = hostInstance.subscribe(() => ctx.onInvalidate());
    await hostInstance.init();
    if (req !== syncSeq && activeProtocolHost === hostInstance) {
      await disposeProtocolHost();
    }
  };

  const unsubController = controller.subscribe(() => {
    const { theme, rawMode } = controller.getUiState();
    activeProtocolHost?.setAppearance(theme, rawMode);
    const activeId = controller.getActiveSession()?.actorId ?? null;
    if (activeId !== activeProtocolActorId) {
      void syncProtocolHost();
    }
  });

  return {
    get theme() {
      return activeProtocolHost ? activeProtocolHost.theme : shell.theme;
    },
    async init(actorId) {
      await controller.init(actorId);
      await syncProtocolHost();
    },
    subscribe: (listener) => {
      const u1 = controller.subscribe(listener);
      return () => {
        u1();
      };
    },
    getView: () => controller.getUiState().view,
    isOverlayView: () => controller.getUiState().view !== "session",
    renderSession: (width, height, mouse, fullscreen) =>
      activeProtocolHost
        ? activeProtocolHost.render(width, height, mouse)
        : shell.render(width, height, mouse, fullscreen),
    renderOverlay: (width, height, mouse) =>
      controller.getUiState().view === "sessions"
        ? shell.renderPicker(height)
          : controller.getUiState().view === "auto-review"
          ? shell.render(width, height, mouse, true).lines
          : legacyLines(controller.render(width, height, mouse).split("\n")),
    handlesKey: (event) =>
      controller.getUiState().view === "session" && activeProtocolHost
        ? activeProtocolHost.handlesKey(event)
        : false,
    handleKey: (event) =>
      controller.getUiState().view === "session" && activeProtocolHost
        ? activeProtocolHost.handleKey(event)
        : controller.handleKey(event),
    insertText: (text) =>
      controller.getUiState().view === "session" && activeProtocolHost
        ? activeProtocolHost.insertText(text)
        : controller.insertText(text),
    async handleWheel(direction, hit) {
      const current = controller.getUiState().view;
      if (current === "session" && activeProtocolHost) {
        await activeProtocolHost.handleWheel(direction);
        return;
      }
      await controller.handleKey({
        name:
          current === "sessions" ||
          current === "models" ||
          current === "marketplace" ||
          current === "providers" ||
          current === "auto-review" ||
          hit?.meta.id === "slash"
            ? direction
            : direction === "up"
              ? "pageup"
              : "pagedown",
      });
    },
    async handleClick(hit) {
      const { id, data } = hit.meta;
      const currentView = controller.getUiState().view;
      if (id === "harness-filter" && currentView === "sessions") {
        controller.selectOverviewHarness(typeof data === "string" ? data : null);
        return;
      }
      if (id === "session" && currentView === "sessions" && typeof data === "string") {
        await controller.switchSession(data);
        await syncProtocolHost();
        return;
      }
      if (currentView === "session" && activeProtocolHost) {
        await activeProtocolHost.handleClick(hit);
        return;
      }
      if (currentView === "session") {
        if (id === "slash" && typeof data === "string") await controller.chooseSlashCommand(data);
        if (id === "cursor" && typeof data === "number") controller.moveCursor(data);
        if (
          (id === "allow" || id === "deny") &&
          data === controller.getActiveSession()?.store.getSnapshot().pendingTraps[0]?.trap_id
        ) {
          await controller.handleInputLine(id === "allow" ? "/approve" : "/deny");
        }
      }
    },
    showNotice: (message) => {
      if (controller.getUiState().view === "session" && activeProtocolHost) {
        activeProtocolHost.showNotice(message);
      } else {
        controller.showNotice(message);
      }
    },
    async dispose() {
      unsubController();
      await disposeProtocolHost();
      protocolMarkdown.dispose?.();
      shell.dispose();
      await controller.dispose();
    },
  };
}

/**
 * Built-in protocol-agnostic Session TUI Shell extension wrapping `TuiController` + `SessionShell`.
 */
export function createSessionShellExtension(): TuiExtension {
  return {
    name: "builtin.shell.session",
    order: 15,
    register(api) {
      api.registerShell?.({
        id: SESSION_SHELL_ID,
        name: "Session",
        priority: 0,
        create: createSessionShellInstance,
      });
    },
  };
}
