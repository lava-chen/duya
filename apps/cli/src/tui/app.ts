import { constants, homedir } from "node:os";
import { terminalCapabilities } from "./engine/terminal/capabilities.js";
import { type LinkTarget } from "./links/target.js";
import { LinkClick } from "./links/click.js";
import { openTarget } from "./links/open.js";
import { ImageResources } from "./images/resource.js";
import { ImagePreview } from "./images/preview.js";
import {
  formatModelProfileLabel,
  HostModelRegistryService,
  type LocalHostHandle,
} from "@duya/client/host";
import {
  AltOverlaySurface, FocusStack, InlineSurface, RenderScheduler, TerminalDriver,
  type Hit, type UiEvent,
} from "./engine/index.js";
import { buildCodingGrants } from "../grants.js";
import { TuiController } from "./controller.js";
import { legacyLines } from "./shell/legacy-lines.js";
import { SessionShell } from "./shell/session-shell.js";
import type { ThemeName } from "./theme.js";

export interface RunTuiAppOptions {
  host: LocalHostHandle;
  cwd: string;
  actorId?: string | null;
  autoApproveProcess?: boolean;
  theme?: ThemeName;
  inline?: boolean;
}

export async function runTuiApp(options: RunTuiAppOptions): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("Interactive TUI requires a TTY. Use `duya run --prompt ...` for non-TTY execution.");
  }

  let closed = false;
  let finish!: () => void;
  let failure: unknown;
  const done = new Promise<void>((resolve) => { finish = resolve; });
  const stop = () => {
    closed = true;
    finish();
  };
  const fail = (error: unknown) => {
    failure = error;
    stop();
  };

  const controller = new TuiController({
    sessions: options.host.sessions,
    harnessName: options.host.codingHarnessName,
    cwd: options.cwd,
    grants: buildCodingGrants({ autoApproveProcess: options.autoApproveProcess }),
    profiles: options.host.profiles.map((p) => ({
      id: p.id,
      ...formatModelProfileLabel(p),
    })),
    registry: new HostModelRegistryService({ dataDir: options.host.dataDir }),
    theme: options.theme,
    onExit: stop,
  });
  const capabilities = terminalCapabilities(process.env);
  const shell = new SessionShell(controller, () => scheduler.schedule(), { cwd: options.cwd, home: homedir(), hyperlinks: capabilities.hyperlinks });
  const images = new ImageResources();
  let preview: ImagePreview | undefined;
  const inline = options.inline ? new InlineSurface((text) => terminal.write(text)) : undefined;
  const overlay = new AltOverlaySurface((text) => terminal.write(text));
  let view: ReturnType<TuiController["getUiState"]>["view"] = "session";
  let leaveOverlay: (() => void) | undefined;
  let mouse = true;
  const linkClick = new LinkClick();
  let keyChain = Promise.resolve();
  const toggleMouse = () => {
    mouse = !mouse;
    terminal.setMouse(mouse);
    scheduler.schedule();
  };
  const enqueue = (handle: () => Promise<void> | void) => {
    keyChain = keyChain.then(async () => {
      if (!closed) await handle();
    }).catch((error: unknown) => controller.showNotice(error instanceof Error ? error.message : String(error)));
  };

  const closePreview = () => {
    if (!preview) return;
    terminal.write(preview.close());
    preview = undefined;
    overlay.close();
    inline?.invalidate();
    scheduler.schedule();
  };
  const showImage = (target: LinkTarget) => {
    if (!capabilities.images) { enqueue(() => openTarget(target)); return; }
    closePreview();
    const next = new ImagePreview(target, capabilities);
    preview = next;
    scheduler.schedule();
    void images.load(target, next.abort.signal).then((resource) => {
      if (!closed && preview === next) { next.resource = resource; scheduler.schedule(); }
    }, (error: unknown) => {
      if (!closed && preview === next) { next.error = error instanceof Error ? error.message : String(error); scheduler.schedule(); }
    });
  };

  const onEvent = (event: UiEvent, hit?: Hit): boolean => {
    if (preview) {
      if (event.type === "key" && (event.name === "escape" || event.ctrl && event.name === "c")) closePreview();
      else if (event.type === "key" && event.name === "o" || event.type === "mouse" && event.action === "press" && event.button === 0 && hit?.meta.id === "image-open") {
        const target = preview.target;
        enqueue(() => openTarget(target));
      } else if (event.type === "mouse" && event.action === "press" && event.button === 0 && hit?.meta.id === "image-close") closePreview();
      return true;
    }
    if (event.type === "key") {
      linkClick.clear();
      if (event.ctrl && event.name === "g") toggleMouse();
      else enqueue(() => controller.handleKey(event));
      return true;
    }
    if (event.type === "paste") {
      linkClick.clear();
      enqueue(() => controller.insertText(event.text));
      return true;
    }
    if (event.type !== "mouse") return false;
    const activation = linkClick.handle(event, hit);
    if (activation) {
      if (activation.id === "image") showImage(activation.target);
      else enqueue(() => openTarget(activation.target));
      return true;
    }
    if (event.shift || event.action === "move") return false;
    if (event.action === "wheel") {
      const name = event.button === 0 ? "up" : "down";
      const current = controller.getUiState().view;
      enqueue(() => controller.handleKey({
        name: current === "sessions" || current === "models" || current === "providers" || hit?.meta.id === "slash"
          ? name : name === "up" ? "pageup" : "pagedown",
      }));
      return true;
    }
    if (event.action !== "press" || event.button !== 0 || !hit) return false;
    const { id, data } = hit.meta;
    enqueue(async () => {
      const currentView = controller.getUiState().view;
      if (id === "session" && currentView === "sessions" && typeof data === "string") {
        await controller.switchSession(data);
      } else if (currentView === "session") {
        if (id === "slash" && typeof data === "string") await controller.chooseSlashCommand(data);
        if (id === "mouse") toggleMouse();
        if (id === "cursor" && typeof data === "number") controller.moveCursor(data);
        if (id === "cancel") await controller.handleInputLine("/cancel");
        if ((id === "allow" || id === "deny") &&
            data === controller.getActiveSession()?.store.getSnapshot().pendingTraps[0]?.trap_id) {
          await controller.handleInputLine(id === "allow" ? "/approve" : "/deny");
        }
      }
    });
    return true;
  };
  const focus = new FocusStack(onEvent);
  const scheduler = new RenderScheduler(() => {
    if (closed) return;
    try {
      const width = process.stdout.columns || 80;
      const height = process.stdout.rows || 24;
      const theme = shell.theme;
      if (preview) {
        const { frame, before, graphics, redraw } = preview.render(width, height, theme, process.env.NO_COLOR === undefined);
        if (redraw) overlay.invalidate();
        if (before) terminal.write(before);
        overlay.render(frame);
        if (graphics) terminal.write(graphics);
        return;
      }
      const nextView = controller.getUiState().view;
      if (view !== nextView) {
        leaveOverlay?.();
        leaveOverlay = undefined;
        if (nextView === "session") {
          if (inline) {
            overlay.close();
            inline.invalidate();
          }
        } else {
          leaveOverlay = focus.push((event, hit) => event.type !== "paste" && onEvent(event, hit));
        }
        view = nextView;
      }
      if (view === "session") {
        const { lines, history } = shell.render(width, height, mouse, !inline);
        const frame = { width, height, lines, theme, hyperlinks: capabilities.hyperlinks, color: process.env.NO_COLOR === undefined };
        if (inline) inline.render(frame, history);
        else overlay.render(frame);
      } else {
        const lines = view === "sessions"
          ? shell.renderPicker(height)
          : legacyLines(controller.render(width, height).split("\n"));
        overlay.render({ width, height, lines, theme, hyperlinks: capabilities.hyperlinks, color: process.env.NO_COLOR === undefined });
      }
    } catch (error) {
      fail(error);
    }
  });
  const terminal = new TerminalDriver({
    input: process.stdin,
    output: process.stdout,
    onResize: () => scheduler.schedule(),
    onSignal: (signal) => {
      process.exitCode = 128 + constants.signals[signal];
      stop();
    },
    restoreSurface: () => {
      overlay.close();
      inline?.close();
    },
    onEvent: (event) => {
      if (event.type === "cursor") inline?.setCursor(event.row, event.col);
      else {
        const hit = event.type === "mouse"
          ? (view === "session" && inline && !preview ? inline : overlay).hit(event.row, event.col)
          : undefined;
        focus.dispatch(event, hit);
      }
    },
  });

  const unsubscribe = controller.subscribe(() => scheduler.schedule());
  try {
    terminal.start();
    inline?.start();
    terminal.setMouse(mouse);
    scheduler.schedule();
    await controller.init(options.actorId);
    await done;
    if (failure !== undefined) throw failure;
  } finally {
    if (preview) terminal.write(preview.close());
    images.clear();
    shell.dispose();
    scheduler.cancel();
    unsubscribe();
    try {
      terminal.close();
    } finally {
      await keyChain;
      await controller.dispose();
    }
  }
}
