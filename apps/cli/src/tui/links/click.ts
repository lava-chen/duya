import type { UiEvent } from "../engine/terminal/input-parser.js";
import type { Hit } from "../engine/render/grid.js";
import { isLinkTarget, type LinkTarget } from "./target.js";

type Mouse = Extract<UiEvent, { type: "mouse" }>;
export class LinkClick {
  private pending?: { id: "link" | "image"; target: LinkTarget; row: number; col: number };
  clear(): void { this.pending = undefined; }
  handle(event: Mouse, hit?: Hit): { id: "link" | "image"; target: LinkTarget } | undefined {
    if (event.shift || event.action === "move" || event.action === "wheel") { this.clear(); return; }
    if (event.action === "press") {
      this.clear();
      if (event.button === 0 && (hit?.meta.id === "link" || hit?.meta.id === "image") && isLinkTarget(hit.meta.data)) {
        this.pending = { id: hit.meta.id, target: hit.meta.data, row: event.row, col: event.col };
      }
    } else if (event.action === "release") {
      const pending = this.pending;
      this.clear();
      if (pending && (event.button === 0 || event.button === 3) && event.row === pending.row && event.col === pending.col && hit?.meta.id === pending.id && isLinkTarget(hit.meta.data) && hit.meta.data.href === pending.target.href) return pending;
    }
  }
}
