import readline from "node:readline";
import type { LocalHostHandle } from "@duya/client/host";
import { buildCodingGrants } from "../grants.js";
import { TuiController, type TuiKeyEvent } from "./controller.js";
import type { ThemeName } from "./theme.js";

export interface RunTuiAppOptions {
  host: LocalHostHandle;
  cwd: string;
  actorId?: string | null;
  autoApproveProcess?: boolean;
  theme?: ThemeName;
}

export async function runTuiApp(options: RunTuiAppOptions): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("Interactive TUI requires a TTY. Use `duya run --prompt ...` for non-TTY execution.");
  }

  let closed = false;
  let resolveDone!: () => void;
  const donePromise = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const controller = new TuiController({
    sessions: options.host.sessions,
    harnessName: options.host.codingHarnessName,
    cwd: options.cwd,
    grants: buildCodingGrants({ autoApproveProcess: options.autoApproveProcess }),
    profiles: options.host.profiles,
    theme: options.theme,
    onExit: () => {
      if (!closed) {
        closed = true;
        resolveDone();
      }
    },
  });

  const paint = () => {
    if (closed) return;
    const cols = process.stdout.columns || 80;
    const rows = process.stdout.rows || 24;
    const frame = controller.render(cols, rows);
    process.stdout.write(`\x1b[2J\x1b[H${frame}`);
  };

  process.stdout.write("\x1b[?1049h\x1b[?25l");
  const unsub = controller.subscribe(paint);
  const onResize = () => paint();
  process.stdout.on("resize", onResize);

  readline.emitKeypressEvents(process.stdin);
  process.stdin.setRawMode(true);
  process.stdin.resume();

  let keyChain = Promise.resolve();
  const onKeypress = (_str: string, key: TuiKeyEvent) => {
    keyChain = keyChain
      .then(() => controller.handleKey(key ?? {}))
      .catch((err: unknown) => {
        process.stderr.write(
          `\nTUI key error: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      });
  };
  process.stdin.on("keypress", onKeypress);

  try {
    await controller.init(options.actorId);
    paint();
    await donePromise;
  } finally {
    process.stdin.off("keypress", onKeypress);
    process.stdout.off("resize", onResize);
    unsub();
    try {
      process.stdin.setRawMode(false);
    } catch {
      // Ignore non-TTY cleanup errors
    }
    process.stdin.pause();
    process.stdout.write("\x1b[?25h\x1b[?1049l");
    await controller.dispose();
  }
}
