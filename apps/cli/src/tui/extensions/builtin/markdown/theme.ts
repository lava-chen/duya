import type { ThemeTokens } from "../../../engine/index.js";
export function markdownTheme(light: boolean): ThemeTokens {
  return {
    heading: light ? 24 : 81, quoteBar: light ? 243 : 244,
    inlineCode: light ? 130 : 222, link: light ? 25 : 75,
    code: light ? 235 : 252, syntaxString: light ? 28 : 114,
    syntaxNumber: light ? 130 : 173, syntaxKeyword: light ? 90 : 176,
    diffAdd: light ? 28 : 114, diffDel: light ? 160 : 203,
  };
}
