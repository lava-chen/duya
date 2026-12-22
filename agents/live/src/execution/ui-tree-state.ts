import type {
  CompactUiNode,
  UiTreeDiff,
  WorldStateSnapshot,
} from "../protocol/index.js";

function cloneNode(node: CompactUiNode): CompactUiNode {
  return {
    element_id: node.element_id,
    role: node.role,
    name: node.name,
    states: [...node.states],
    logical_bbox: [
      node.logical_bbox[0],
      node.logical_bbox[1],
      node.logical_bbox[2],
      node.logical_bbox[3],
    ],
    sensitive: node.sensitive,
  };
}

function sanitizeInlineText(value: string): string {
  return value.replaceAll(/[\r\n\t]+/g, " ").replaceAll('"', '\\"').trim();
}

/**
 * Maintains an incremental, epoch-checked accessibility tree mirror derived from
 * `WorldStateSnapshot` and `UiTreeDiff` updates. Shared across Realtime,
 * Decision/Planner, and Motor harnesses.
 */
export class UiTreeState {
  private uiEpoch = 0;
  private activeAppId: string | undefined;
  private activeWindowTitle: string | undefined;
  private readonly nodeMap = new Map<string, CompactUiNode>();
  private needsResync = false;

  /**
   * Applies a snapshot. If the snapshot carries only a `ui_tree_diff` with no
   * baseline `elements`, it is routed through `applyDiff` so incremental
   * observations never wipe the cached tree.
   */
  applySnapshot(snapshot: WorldStateSnapshot): void {
    if (snapshot.ui_tree_diff && snapshot.elements.length === 0) {
      this.applyDiff(snapshot.ui_tree_diff);
      return;
    }

    this.nodeMap.clear();
    for (const node of snapshot.elements) {
      this.nodeMap.set(node.element_id, cloneNode(node));
    }
    this.uiEpoch = snapshot.ui_epoch;
    this.activeAppId = snapshot.active_app_id;
    this.activeWindowTitle = snapshot.active_window_title;
    this.needsResync = false;
  }

  /**
   * Applies an incremental UI tree diff when `base_ui_epoch` matches the local
   * epoch. On mismatch, flags `requiresResync` and leaves current state intact.
   */
  applyDiff(diff: UiTreeDiff): boolean {
    if (diff.base_ui_epoch !== this.uiEpoch) {
      this.needsResync = true;
      return false;
    }

    if (diff.active_app_id !== undefined) {
      this.activeAppId = diff.active_app_id;
    }
    if (diff.active_window_title !== undefined) {
      this.activeWindowTitle = diff.active_window_title;
    }
    for (const id of diff.removed_ids) {
      this.nodeMap.delete(id);
    }
    for (const node of diff.updated) {
      this.nodeMap.set(node.element_id, cloneNode(node));
    }
    for (const node of diff.added) {
      this.nodeMap.set(node.element_id, cloneNode(node));
    }
    this.uiEpoch = diff.ui_epoch;
    this.needsResync = false;
    return true;
  }

  get requiresResync(): boolean {
    return this.needsResync;
  }

  get epoch(): number {
    return this.uiEpoch;
  }

  get appId(): string | undefined {
    return this.activeAppId;
  }

  get windowTitle(): string | undefined {
    return this.activeWindowTitle;
  }

  get nodes(): readonly CompactUiNode[] {
    return Array.from(this.nodeMap.values());
  }

  findById(elementId: string): CompactUiNode | undefined {
    return this.nodeMap.get(elementId);
  }

  /**
   * Returns the smallest-area node enclosing `(x, y)` in logical coordinates,
   * skipping nodes with non-positive width or height.
   */
  findElementAt(x: number, y: number): CompactUiNode | undefined {
    let best: CompactUiNode | undefined;
    let bestArea = Number.POSITIVE_INFINITY;

    for (const node of this.nodeMap.values()) {
      const [bx, by, bw, bh] = node.logical_bbox;
      if (bw <= 0 || bh <= 0) continue;
      if (x < bx || x > bx + bw || y < by || y > by + bh) continue;

      const area = bw * bh;
      if (area < bestArea) {
        bestArea = area;
        best = node;
      }
    }

    return best;
  }

  /**
   * Formats a compact, deterministic representation usable directly in prompts
   * for both Realtime tool-use and Decision/Planner models.
   */
  formatCompactForModel(maxElements = 200): string {
    const limit = Math.max(0, Math.floor(maxElements));
    const app = this.activeAppId ? sanitizeInlineText(this.activeAppId) : "unknown";
    const title = this.activeWindowTitle ? sanitizeInlineText(this.activeWindowTitle) : "";
    const resyncTag = this.needsResync ? " [RESYNC_REQUIRED]" : "";
    const lines: string[] = [
      `app=${app} window="${title}" epoch=${this.uiEpoch}${resyncTag}`,
    ];

    let emitted = 0;
    for (const node of this.nodeMap.values()) {
      if (emitted >= limit) break;
      const [x, y, w, h] = node.logical_bbox;
      const statesPart = node.states.length > 0 ? ` [${node.states.join(",")}]` : "";
      const sensitivePart = node.sensitive ? " [SENSITIVE]" : "";
      lines.push(
        `[${node.element_id}] ${node.role} "${sanitizeInlineText(node.name)}" @(${x},${y},${w},${h})${statesPart}${sensitivePart}`,
      );
      emitted += 1;
    }

    const omitted = this.nodeMap.size - emitted;
    if (omitted > 0) {
      lines.push(`... (${omitted} more elements omitted)`);
    }

    return lines.join("\n");
  }
}
