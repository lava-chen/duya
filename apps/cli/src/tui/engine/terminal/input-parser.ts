export interface KeyEvent {
  readonly type: "key";
  readonly name?: string;
  readonly sequence: string;
  readonly ctrl?: boolean;
  readonly meta?: boolean;
  readonly shift?: boolean;
}

export type UiEvent =
  | KeyEvent
  | { readonly type: "paste"; readonly text: string }
  | { readonly type: "cursor"; readonly row: number; readonly col: number }
  | { readonly type: "mouse"; readonly action: "press" | "release" | "wheel" | "move"; readonly button: number; readonly row: number; readonly col: number; readonly shift: boolean };

const pasteEnd = "\x1b[201~";
const csiKeys: Partial<Record<string, string>> = { A: "up", B: "down", C: "right", D: "left", H: "home", F: "end", Z: "tab" };
const tildeKeys: Partial<Record<number, string>> = { 1: "home", 3: "delete", 4: "end", 5: "pageup", 6: "pagedown", 7: "home", 8: "end" };
const kittyKeys: Partial<Record<number, string>> = {
  9: "tab", 13: "return", 27: "escape", 127: "backspace", 57349: "delete",
  57350: "left", 57351: "right", 57352: "up", 57353: "down", 57354: "pageup",
  57355: "pagedown", 57356: "home", 57357: "end",
};

function key(sequence: string, name?: string, mods = 1): KeyEvent {
  const bits = mods - 1;
  return { type: "key", name, sequence, shift: !!(bits & 1), meta: !!(bits & 2), ctrl: !!(bits & 4) };
}

function plainKey(text: string, alt = false): KeyEvent {
  const code = text.codePointAt(0)!;
  const mods = alt ? 3 : 1;
  if (code === 13 || code === 10) return key(text, "return", mods);
  if (code === 9) return key(text, "tab", mods);
  if (code === 127 || code === 8) return key(text, "backspace", mods);
  if (code >= 1 && code <= 26) return key(text, String.fromCharCode(96 + code), mods + 4);
  return key(text, text.toLowerCase(), mods + (/^[A-Z]$/.test(text) ? 1 : 0));
}

function decodeCsi(body: string, end: string): UiEvent | undefined {
  if (end === "R" && /^\d+;\d+$/.test(body)) {
    const [row, col] = body.split(";").map(Number);
    if (row > 0 && col > 0) return { type: "cursor", row: row - 1, col: col - 1 };
  }
  if ((end === "M" || end === "m") && /^<\d+;\d+;\d+$/.test(body)) {
    const [button, col, row] = body.slice(1).split(";").map(Number);
    if (col > 0 && row > 0) {
      return { type: "mouse", action: button & 64 ? "wheel" : button & 32 ? "move" : end === "M" ? "press" : "release",
        button: button & 3, col: col - 1, row: row - 1, shift: !!(button & 4) };
    }
  }
  if (body && !/^\d+(:\d+)*(;\d+(:\d+)*)*$/.test(body)) return;
  const [code, modifier, extra] = body.split(";");
  const [mods, event] = (modifier ?? "1").split(":").map(Number);
  if (end === "u" && event !== 3) {
    const value = Number(code.split(":")[0]);
    if (value > 0 && value <= 0x10ffff) {
      const text = String.fromCodePoint(value);
      const name = kittyKeys[value];
      return key(name && name !== "return" ? "" : text, name ?? text.toLowerCase(), mods);
    }
  }
  if (end === "~" && tildeKeys[Number(code)]) return key("", tildeKeys[Number(code)], mods);
  if (end === "~" && code === "27" && extra === "13") return key("\r", "return", mods);
  if (csiKeys[end]) return key("", csiKeys[end], end === "Z" ? 2 : mods);
}

export class InputParser {
  private pending = "";
  private paste: string[] | undefined;

  get pendingEscape(): boolean {
    return !this.paste && this.pending === "\x1b";
  }

  flushEscape(): KeyEvent | undefined {
    if (!this.pendingEscape) return;
    this.pending = "";
    return key("\x1b", "escape");
  }

  feed(chunk: string): UiEvent[] {
    this.pending += chunk;
    const events: UiEvent[] = [];
    while (this.pending.length) {
      if (this.paste) {
        const end = this.pending.indexOf(pasteEnd);
        if (end < 0) {
          let keep = Math.min(this.pending.length, pasteEnd.length - 1);
          while (keep && !this.pending.endsWith(pasteEnd.slice(0, keep))) keep--;
          this.paste.push(this.pending.slice(0, this.pending.length - keep));
          this.pending = this.pending.slice(this.pending.length - keep);
          break;
        }
        this.paste.push(this.pending.slice(0, end));
        events.push({ type: "paste", text: this.paste.join("").replace(/\r\n?/g, "\n") });
        this.paste = undefined;
        this.pending = this.pending.slice(end + pasteEnd.length);
        continue;
      }
      if (this.pending.startsWith("\x1b[") || this.pending.startsWith("\x1bO")) {
        const introducer = this.pending[1];
        const match = /^[0-?]*[ -/]*([@-~])/.exec(this.pending.slice(2));
        if (match) {
          const body = match[0].slice(0, -1);
          this.pending = this.pending.slice(match[0].length + 2);
          if (introducer === "[" && body === "200" && match[1] === "~") this.paste = [];
          else {
            const event = decodeCsi(body, match[1]);
            if (event) events.push(event);
          }
          continue;
        }
        if (this.pending.length < 128 && /^[0-?]*[ -/]*$/.test(this.pending.slice(2))) break;
        this.pending = this.pending.slice(2);
        continue;
      }
      const alt = this.pending.startsWith("\x1b");
      if (alt && this.pending.length === 1) break;
      const text = String.fromCodePoint(this.pending.codePointAt(alt ? 1 : 0)!);
      this.pending = this.pending.slice(text.length + Number(alt));
      if (alt && text === "\x1b") {
        events.push(key(text, "escape"));
        this.pending = text + this.pending;
      } else events.push(plainKey(text, alt));
    }
    return events;
  }
}
