import type { TuiExtension, TuiShellContext, TuiShellInstance } from "../../extensions/types.js";
import { legacyLines } from "../../rendering/legacy-lines.js";
import { TuiController } from "./controller.js";
import { SessionShell } from "./session-shell.js";

export const SESSION_SHELL_ID = "builtin.session";

function createSessionShellInstance(ctx: TuiShellContext): TuiShellInstance {
  let controller!: TuiController;
  controller = new TuiController({
    sessions: ctx.sessions,
    harnessName: ctx.defaultHarnessName ?? "",
    defaultProtocol: ctx.defaultProtocol ?? null,
    defaultTraits: ctx.defaultTraits ? [...ctx.defaultTraits] : [],
    cwd: ctx.cwd,
    environment: ctx.environment,
    startNewSession: ctx.startNewSession,
    grants: ctx.grants,
    agentClientCommands: ctx.agentClientCommands,
    runAgentClientAction: ctx.runAgentClientAction,
    runHostInteraction: ctx.runHostInteraction,
    provisionAutoWorkspace: ctx.provisionAutoWorkspace,
    autoReview: ctx.autoReview,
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

  return {
    get theme() {
      return shell.theme;
    },
    init: (actorId) => controller.init(actorId),
    subscribe: (listener) => controller.subscribe(listener),
    getView: () => controller.getUiState().view,
    isOverlayView: () => controller.getUiState().view !== "session",
    renderSession: (width, height, mouse, fullscreen) =>
      shell.render(width, height, mouse, fullscreen),
    renderOverlay: (width, height, mouse) =>
      controller.getUiState().view === "sessions"
        ? shell.renderPicker(height)
        : controller.getUiState().view === "auto-review"
          ? shell.render(width, height, mouse, true).lines
          : legacyLines(controller.render(width, height, mouse).split("\n")),
    handleKey: (event) => controller.handleKey(event),
    insertText: (text) => controller.insertText(text),
    async handleWheel(direction, hit) {
      const current = controller.getUiState().view;
      await controller.handleKey({
        name:
          current === "sessions" ||
          current === "models" ||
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
      if (id === "session" && currentView === "sessions" && typeof data === "string") {
        await controller.switchSession(data);
      } else if (currentView === "session") {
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
    showNotice: (message) => controller.showNotice(message),
    async dispose() {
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
