import type { TerminalCapabilities } from "../../../engine/terminal/capabilities.js";
import type { SurfaceFrame } from "../../../engine/render/surface.js";
import type { StyledLine, ThemeTokens } from "../../../engine/text/style.js";
import type { LinkTarget } from "../../../links/target.js";
import { wrapSpans } from "../../../rendering/width.js";
import type { ImageResource } from "./resource.js";

let nextId = 0x44590000;

export function imageSequence(resource: ImageResource, protocol: NonNullable<TerminalCapabilities["images"]>, id: number, columns: number, rows: number): string {
  if (!resource.data || resource.data.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(resource.data)) throw new Error("Invalid image payload");
  if (![id, columns, rows].every((value) => Number.isSafeInteger(value) && value > 0)) throw new Error("Invalid image placement");
  if (protocol === "kitty") {
    if (resource.mime !== "image/png") return "";
    let result = "";
    for (let at = 0; at < resource.data.length; at += 4096) {
      const more = at + 4096 < resource.data.length ? 1 : 0;
      const header = at ? `m=${more}` : `a=T,f=100,t=d,i=${id},c=${columns},r=${rows},C=1,q=2,m=${more}`;
      result += `\x1b_G${header};${resource.data.slice(at, at + 4096)}\x1b\\`;
    }
    return result;
  }
  let result = `\x1b]1337;MultipartFile=inline=1;size=${resource.bytes};width=${columns};height=${rows};preserveAspectRatio=1\x07`;
  for (let at = 0; at < resource.data.length; at += 65536) result += `\x1b]1337;FilePart=${resource.data.slice(at, at + 65536)}\x07`;
  return result + "\x1b]1337;FileEnd\x07";
}

/** Images live in a dedicated overlay so text scrolling never bisects graphics. */
export class ImagePreview {
  resource?: ImageResource;
  error?: string;
  private id = ++nextId;
  private drawn = false;
  private key?: string;
  private renderedResource?: ImageResource;
  readonly abort = new AbortController();
  constructor(readonly target: LinkTarget, private readonly capabilities: TerminalCapabilities) {}

  render(width: number, height: number, theme: ThemeTokens, color: boolean): { frame: SurfaceFrame; before: string; graphics: string; redraw: boolean } {
    width = Math.max(1, Math.floor(width));
    height = Math.max(1, Math.floor(height));
    const header: StyledLine = { spans: [{ text: "Image", style: { bold: true } }, { text: "  [Close]", style: { fg: "accent" }, hit: { id: "image-close", cursor: "pointer" } }] };
    const footer: StyledLine = { spans: [{ text: "Esc Close  ", style: { fg: "muted" } }, { text: "o Open externally", style: { fg: "accent" }, hit: { id: "image-open", cursor: "pointer" } }] };
    const resource = this.resource;
    const supported = !this.error && resource && this.capabilities.images && (this.capabilities.images !== "kitty" || resource.mime === "image/png");
    const message = this.error ?? (!resource ? "Loading image…" : !supported ? "Use Open externally to view this image" : "");
    const body = [
      ...wrapSpans([{ text: this.target.kind === "file" ? this.target.path : this.target.href, style: { fg: "link", underline: true }, href: this.capabilities.hyperlinks ? this.target.href : undefined, hit: { id: "image-open", cursor: "pointer" } }], width).slice(0, 1),
      ...wrapSpans([{ text: message, style: { fg: this.error ? "warning" : "muted" } }], width),
    ];
    // Keep dismissal available even when an error wraps beyond the viewport.
    const lines: StyledLine[] = height === 1 ? [] : [header, ...body.slice(0, height - 2)];
    while (lines.length < height - 1) lines.push({ spans: [] });
    lines.push(footer);
    let graphics = "", before = "", redraw = false;
    const key = `${width}:${height}:${Boolean(resource)}:${Boolean(this.error)}`;
    if (key !== this.key || resource !== this.renderedResource) {
      redraw = true;
      before = this.drawn ? this.capabilities.images === "kitty" ? this.deleteSequence() : "\x1b[2J" : "";
      this.drawn = false;
      if (supported && height >= 5 && width >= 4) {
        let columns = Math.max(1, Math.min(80, width - 2, Math.ceil(resource.width / 8)));
        let rows = Math.max(1, Math.ceil(columns * resource.height / resource.width / 2));
        if (rows > height - 4) { rows = height - 4; columns = Math.max(1, Math.floor(rows * resource.width / resource.height * 2)); }
        const col = Math.floor((width - columns) / 2) + 1;
        graphics = `\x1b7\x1b[3;${col}H${imageSequence(resource, this.capabilities.images!, this.id, columns, rows)}\x1b8`;
        this.drawn = true;
      }
      this.key = key;
      this.renderedResource = resource;
    }
    return { frame: { width, height, lines: lines.slice(0, height), theme, color, hyperlinks: this.capabilities.hyperlinks }, before, graphics, redraw };
  }
  private deleteSequence(): string { return `\x1b_Ga=d,d=I,i=${this.id},q=2\x1b\\`; }
  close(): string {
    this.abort.abort();
    const cleanup = this.drawn && this.capabilities.images === "kitty" ? this.deleteSequence() : "";
    this.drawn = false;
    return cleanup;
  }
}
