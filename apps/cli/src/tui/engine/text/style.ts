import type {
  ColorToken,
  RgbColor,
  Style,
  StyledLine,
  ThemeTokens,
} from "@duya/tui-sdk";
import type { UiEvent } from "../terminal/input-parser.js";

export type {
  ColorToken,
  HitMeta,
  RgbColor,
  Style,
  StyledLine,
  StyledSpan,
  ThemeTokens,
} from "@duya/tui-sdk";

export interface RenderContext {
  readonly theme: ThemeTokens;
}

export interface TuiComponent {
  invalidate(): void;
  render(width: number, ctx: RenderContext): readonly StyledLine[];
  handleEvent?(event: UiEvent): boolean;
}

function colorCode(color: ColorToken | RgbColor | undefined, theme: ThemeTokens, base: number): string[] {
  const value = typeof color === "string" ? theme[color] : color;
  if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 255) {
    return [String(base), "5", String(value)];
  }
  if (Array.isArray(value) && value.length === 3 && value.every((channel) => Number.isInteger(channel) && channel >= 0 && channel <= 255)) {
    return [String(base), "2", ...value.map(String)];
  }
  return [];
}

export function styleSequence(style: Style, theme: ThemeTokens): string {
  const codes = ["0", ...colorCode(style.fg, theme, 38), ...colorCode(style.bg, theme, 48)];
  if (style.bold) codes.push("1");
  if (style.dim) codes.push("2");
  if (style.italic) codes.push("3");
  if (style.strikethrough) codes.push("9");
  if (style.underline) codes.push("4");
  if (style.inverse) codes.push("7");
  return `\x1b[${codes.join(";")}m`;
}
