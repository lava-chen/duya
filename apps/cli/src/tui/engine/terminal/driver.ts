import { StringDecoder } from "node:string_decoder";
import { InputParser, type UiEvent } from "./input-parser.js";

interface DriverOptions {
  input: NodeJS.ReadStream;
  output: NodeJS.WriteStream;
  onEvent(event: UiEvent): void;
  onResize(): void;
  onSignal(signal: NodeJS.Signals): void;
  restoreSurface(): void;
}

const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export class TerminalDriver {
  private readonly parser = new InputParser();
  private readonly decoder = new StringDecoder("utf8");
  private escapeTimer?: NodeJS.Timeout;
  private started = false;
  private mouse = false;
  private wasRaw = false;
  private wasPaused = false;
  private readonly signalHandlers = new Map<NodeJS.Signals, () => void>();

  constructor(private readonly options: DriverOptions) {}

  start(): void {
    const { input, output, onResize } = this.options;
    if (this.started) return;
    if (!input.isTTY || !output.isTTY) throw new Error("Interactive terminal output requires a TTY.");
    this.wasRaw = input.isRaw;
    this.wasPaused = input.isPaused();
    input.setRawMode(true);
    this.started = true;
    process.once("exit", this.close);
    for (const signal of signals) {
      const handler = () => {
        this.close();
        this.options.onSignal(signal);
      };
      this.signalHandlers.set(signal, handler);
      process.once(signal, handler);
    }
    this.write("\x1b[?25l\x1b[?2004h\x1b[>1u");
    input.on("data", this.onData);
    output.on("resize", onResize);
    input.resume();
  }

  write(text: string): void {
    if (this.started && text) this.options.output.write(text);
  }

  setMouse(enabled: boolean): void {
    if (enabled === this.mouse) return;
    this.mouse = enabled;
    this.write(enabled ? "\x1b[?1000h\x1b[?1002h\x1b[?1006h" : "\x1b[?1006l\x1b[?1002l\x1b[?1000l");
  }

  copyText(text: string): void {
    this.write(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`);
  }

  private readonly onData = (bytes: Buffer | string) => {
    clearTimeout(this.escapeTimer);
    const events = this.parser.feed(typeof bytes === "string" ? bytes : this.decoder.write(bytes));
    for (const event of events) {
      if (!this.started) break;
      this.options.onEvent(event);
    }
    if (this.parser.pendingEscape) {
      this.escapeTimer = setTimeout(() => {
        const event = this.parser.flushEscape();
        if (this.started && event) this.options.onEvent(event);
      }, 30);
    }
  };

  readonly close = (): void => {
    if (!this.started) return;
    const { input, output, onResize, restoreSurface } = this.options;
    clearTimeout(this.escapeTimer);
    input.off("data", this.onData);
    output.off("resize", onResize);
    process.off("exit", this.close);
    for (const [signal, handler] of this.signalHandlers) process.off(signal, handler);
    this.signalHandlers.clear();
    try {
      restoreSurface();
    } finally {
      try {
        this.setMouse(false);
        this.write("\x1b[<u\x1b[?2004l\x1b[?25h\x1b[0m");
      } finally {
        this.started = false;
        input.setRawMode(this.wasRaw);
        if (this.wasPaused || input.listenerCount("data") === 0) input.pause();
      }
    }
  };
}
