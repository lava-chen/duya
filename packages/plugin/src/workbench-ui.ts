import { z } from "zod";

const common = {
  id: z.string().regex(/^[a-z][a-z0-9.-]{0,63}$/),
  point: z.string().regex(/^[a-z][a-z0-9.-]{0,95}\/v[1-9][0-9]*$/),
  title: z.string().trim().min(1).max(80),
};
const contribution = z.union([
  z.object({ ...common, text: z.string().trim().min(1).max(2000) }).strict(),
  z.object({ ...common, point: z.literal("workbench.panel/v1"), content: z.literal("revision-pages/v1") }).strict(),
]);

const tokenColors = z.record(z.string().max(64), z.string().regex(/^#(?:[a-f0-9]{3}|[a-f0-9]{4}|[a-f0-9]{6}|[a-f0-9]{8})$/i))
  .refine(tokens => Object.keys(tokens).length <= 16);
const declaration = z.object({
  version: z.literal(1),
  views: z.array(contribution).max(8),
  tokens: tokenColors.optional(),
  themes: z.array(z.object({
    id: common.id, title: common.title,
    light: tokenColors, dark: tokenColors,
  }).strict()).max(8).optional(),
}).strict().refine(value => new Set(value.views.map(view => view.id)).size === value.views.length &&
  new Set(value.themes?.map(theme => theme.id)).size === (value.themes?.length ?? 0));

export type WorkbenchUiDeclaration = z.infer<typeof declaration>;

/** The manifest's existing UI entry is the transport. Only this inert block is consumed. */
export function readWorkbenchUiDeclaration(html: string): WorkbenchUiDeclaration | undefined {
  if (html.length > 512 * 1024) return;
  const tag = /<script type="application\/json" id="duya-workbench-ui">([\s\S]*?)<\/script\s*>/g;
  const first = tag.exec(html);
  if (!first || first[1]!.length > 16 * 1024 || tag.exec(html)) return;
  try {
    const result = declaration.safeParse(JSON.parse(first[1]!));
    if (result.success) return result.data;
  } catch {
    // Invalid installed contributions do not bring down the active Harness.
  }
}
