import type { MarketplacePort } from "@duya/plugin";
import type { TuiAutoReview } from "./auto-review.js";
import type { TuiAutoWorkspace } from "./session-profile.js";
import type { EnvironmentBinding } from "@duya-ai/protocol";
import { constants, homedir } from "node:os";
import { formatModelProfileLabel, HostModelRegistryService } from "@duya/client/host";
import type { PresentedHost } from "../agent-session.js";
import type { GrantSpec } from "@duya-ai/protocol";
import type { AgentCommandDescriptor } from "@duya/plugin";
import {
  AltOverlaySurface,
  FocusStack,
  InlineSurface,
  RenderScheduler,
  TerminalDriver,
  type Hit,
  type UiEvent,
} from "./engine/index.js";
import { terminalCapabilities } from "./engine/terminal/capabilities.js";
import type {
  ImageOverlayInstance,
  TuiAgentClientAction,
  TuiHostInteraction,
  TuiExtension,
  TuiHarnessChoice,
} from "./extensions/types.js";
import type { TuiExtensionRegistry } from "./runtime/registry.js";
import { connectClient, type KernelClient } from "@duya-ai/client-sdk";
import { LinkClick } from "./links/click.js";
import type { LinkTarget } from "./links/target.js";
import {
  activateTui,
  type ClientActivationPlan,
} from "./runtime/activation.js";
import { loadTuiPluginsFromDisk } from "./runtime/plugin-loader.js";
import { createProtocolHostClient } from "./runtime/protocol-client.js";
import type { ThemeName } from "./theme.js";

export interface RunTuiAppOptions {
  host: PresentedHost;
  cwd: string;
  environment?: EnvironmentBinding;
  startNewSession?: boolean;
  actorId?: string | null;
  grants: GrantSpec[];
  agentClientCommands?: ReadonlyMap<string, readonly AgentCommandDescriptor[]>;
  runAgentClientAction?: TuiAgentClientAction;
  runHostInteraction?: (registry: TuiExtensionRegistry) => TuiHostInteraction;
  provisionAutoWorkspace?: TuiAutoWorkspace;
  autoReview?: TuiAutoReview;
  marketplace?: MarketplacePort;
  subscribeHostNotices?: (listener: (message: string) => void) => () => void;
  reconnectKernel?: () => Promise<KernelClient>;
  theme?: ThemeName;
  inline?: boolean;
  bundledPluginDirs?: ReadonlyArray<string>;
  defaultHarnessName?: string | null;
  defaultProtocol?: string | null;
  defaultTraits?: ReadonlyArray<string>;
  activationPlan?: Partial<ClientActivationPlan>;
  extensions?: ReadonlyArray<TuiExtension>;
  harnessChoices?: ReadonlyArray<TuiHarnessChoice>;
}

export async function runTuiApp(options: RunTuiAppOptions): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(
      "Interactive TUI requires a TTY. Use `duya run --prompt ...` for non-TTY execution.",
    );
  }

  let closed = false;
  let finish!: () => void;
  let failure: unknown;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const stop = () => {
    closed = true;
    finish();
  };
  const fail = (error: unknown) => {
    failure = error;
    stop();
  };

  const capabilities = terminalCapabilities(process.env);
  const diskPlugins = await loadTuiPluginsFromDisk({
    dataDir: options.host.dataDir,
    cwd: options.cwd,
    bundledPluginDirs: options.bundledPluginDirs,
    planOverride: options.activationPlan,
  });
  const extensions = [...diskPlugins.extensions, ...(options.extensions ?? [])];
  const activated = activateTui({
    plan: diskPlugins.plan,
    extraExtensions: extensions,
    capabilities,
  });
  if (!activated.shell) {
    throw new Error(
      `No TUI shell registered for activeShell=${activated.plan.activeShell ?? "(default)"}`,
    );
  }

  const defaultProtocol = options.defaultProtocol ?? null;
  const defaultTraits =
    options.defaultTraits ??
    (defaultProtocol ? activated.registry.resolveTraits(defaultProtocol, []) : []);

  let activeKernelClient = options.host.client;
  const protocolHost = createProtocolHostClient(
    () => activeKernelClient,
    {
      onReconnect: async () => {
        activeKernelClient = options.reconnectKernel
          ? await options.reconnectKernel()
          : await connectClient(options.host.socketPath);
        return activeKernelClient;
      },
    },
  );

  const shell = activated.shell.create({
    sessions: options.host.sessions,
    listComposerResources: async prefix => (await activeKernelClient.resources.list(prefix)).resources,
    protocolHost,
    modelProfiles: options.host.profiles.map(profile => ({ id: profile.id, ...formatModelProfileLabel(profile) })),
    modelRegistry: new HostModelRegistryService({ dataDir: options.host.dataDir }),
    mountModelProfile: options.host.mountModelProfile,
    readModelServiceStatus: () => activeKernelClient.call("models.services.status", {}),
    cwd: options.cwd,
    environment: options.environment,
    startNewSession: options.startNewSession,
    home: homedir(),
    capabilities,
    grants: options.grants,
    harnessChoices: options.harnessChoices,
    agentClientCommands: options.agentClientCommands,
    runAgentClientAction: options.runAgentClientAction,
    runHostInteraction: options.runHostInteraction?.(activated.registry),
    provisionAutoWorkspace: options.provisionAutoWorkspace,
    autoReview: options.autoReview,
    marketplace: options.marketplace,
    defaultHarnessName: options.defaultHarnessName ?? options.host.defaultHarnessName,
    defaultProtocol,
    defaultTraits,
    theme: options.theme,
    registry: activated.registry,
    markdownBinding: activated.markdownBinding,
    onInvalidate: () => scheduler.schedule(),
    onExit: stop,
  });

  let preview: ImageOverlayInstance | undefined;
  const inline = options.inline
    ? new InlineSurface((text) => terminal.write(text))
    : undefined;
  const overlay = new AltOverlaySurface((text) => terminal.write(text));
  let view = shell.getView();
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
    keyChain = keyChain
      .then(async () => {
        if (!closed) await handle();
      })
      .catch((error: unknown) =>
        shell.showNotice(error instanceof Error ? error.message : String(error)),
      );
  };

  const closePreview = () => {
    if (!preview) return;
    terminal.write(preview.close());
    preview = undefined;
    overlay.close();
    inline?.invalidate();
    scheduler.schedule();
  };
  const showImageOverlay = (target: LinkTarget): boolean => {
    const renderer = activated.imageRenderer;
    if (!renderer) return false;
    closePreview();
    preview = renderer.createOverlay(target, capabilities, () => {
      if (!closed) scheduler.schedule();
    });
    scheduler.schedule();
    return true;
  };

  const onEvent = (event: UiEvent, hit?: Hit): boolean => {
    if (preview) {
      if (
        event.type === "key" &&
        (event.name === "escape" || (event.ctrl && event.name === "c"))
      ) {
        closePreview();
      } else if (
        (event.type === "key" && event.name === "o") ||
        (event.type === "mouse" &&
          event.action === "press" &&
          event.button === 0 &&
          hit?.meta.id === "image-open")
      ) {
        const target = preview.target;
        enqueue(async () => {
          await activated.registry.handleLink(target, {
            id: "link",
            capabilities,
            showImageOverlay: () => false,
          });
        });
      } else if (
        event.type === "mouse" &&
        event.action === "press" &&
        event.button === 0 &&
        hit?.meta.id === "image-close"
      ) {
        closePreview();
      }
      return true;
    }
    if (event.type === "key") {
      linkClick.clear();
      if (((event.ctrl && event.name === "g") && !shell.handlesKey?.(event)) || (shell.getView() === "settings" && event.sequence === "m")) toggleMouse();
      else enqueue(() => shell.handleKey(event));
      return true;
    }
    if (event.type === "paste") {
      linkClick.clear();
      enqueue(() => shell.insertText(event.text));
      return true;
    }
    if (event.type !== "mouse") return false;
    const activation = linkClick.handle(event, hit);
    if (activation) {
      enqueue(async () => {
        await activated.registry.handleLink(activation.target, {
          id: activation.id,
          capabilities,
          showImageOverlay,
        });
      });
      return true;
    }
    if (event.shift || event.action === "move") return false;
    if (event.action === "wheel") {
      const direction = event.button === 0 ? "up" : "down";
      enqueue(() => shell.handleWheel(direction, hit));
      return true;
    }
    if (event.action !== "press" || event.button !== 0 || !hit) return false;
    enqueue(() => shell.handleClick(hit, { toggleMouse }));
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
        const { frame, before, graphics, redraw } = preview.render(
          width,
          height,
          theme,
          process.env.NO_COLOR === undefined,
        );
        if (redraw) overlay.invalidate();
        if (before) terminal.write(before);
        overlay.render(frame);
        if (graphics) terminal.write(graphics);
        return;
      }
      const nextView = shell.getView();
      const isOverlay = shell.isOverlayView();
      if (view !== nextView) {
        leaveOverlay?.();
        leaveOverlay = undefined;
        if (!isOverlay) {
          if (inline) {
            overlay.close();
            inline.invalidate();
          }
        } else {
          leaveOverlay = focus.push(
            (event, hit) => event.type !== "paste" && onEvent(event, hit),
          );
        }
        view = nextView;
      }
      if (!isOverlay) {
        const { lines, history } = shell.renderSession(
          width,
          height,
          mouse,
          !inline,
        );
        const frame = {
          width,
          height,
          lines,
          theme,
          hyperlinks: capabilities.hyperlinks,
          color: process.env.NO_COLOR === undefined,
        };
        if (inline) inline.render(frame, history);
        else overlay.render(frame);
      } else {
        const lines = shell.renderOverlay(width, height, mouse);
        overlay.render({
          width,
          height,
          lines,
          theme,
          hyperlinks: capabilities.hyperlinks,
          color: process.env.NO_COLOR === undefined,
        });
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
        const hit =
          event.type === "mouse"
            ? (!shell.isOverlayView() && inline && !preview
                ? inline
                : overlay
              ).hit(event.row, event.col)
            : undefined;
        focus.dispatch(event, hit);
      }
    },
  });

  const unsubscribe = shell.subscribe(() => scheduler.schedule());
  const unsubscribeHost = options.subscribeHostNotices?.(message => shell.showNotice(message));
  try {
    terminal.start();
    inline?.start();
    terminal.setMouse(mouse);
    scheduler.schedule();
    await shell.init(options.actorId);
    await done;
    if (failure !== undefined) throw failure;
  } finally {
    if (preview) terminal.write(preview.close());
    activated.registry.disposeServices();
    scheduler.cancel();
    unsubscribe();
    unsubscribeHost?.();
    try {
      terminal.close();
    } finally {
      await keyChain;
      await shell.dispose();
    }
  }
}
