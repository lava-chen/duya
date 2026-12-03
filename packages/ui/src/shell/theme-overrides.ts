// Colors only: the host never constructs a style element from untrusted CSS text.
const colorTokens = [
  "bg-canvas", "bg-surface", "bg-elevated", "border-subtle", "text-primary",
  "text-secondary", "bg-selected", "focus", "accent", "on-accent",
] as const;
export type ShellThemeTokens = Partial<Record<(typeof colorTokens)[number], string>>;

export function shellThemeOverrideCss(tokens?: ShellThemeTokens): string {
  const declarations = colorTokens.flatMap(name => {
    const value = tokens?.[name];
    return typeof value === "string" && /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value)
      ? [`--duya-${name}:${value};`] : [];
  });
  return declarations.length ? `@layer duya.override { [data-duya-shell] { ${declarations.join("")} } }` : "";
}
