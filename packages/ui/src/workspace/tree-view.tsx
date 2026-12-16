import React, { useRef, type KeyboardEvent, type ReactNode } from "react";
export interface TreeItem {
  readonly id: string;
  readonly label: ReactNode;
  readonly children?: readonly TreeItem[];
}

/** A navigable nested list. Native buttons keep each item keyboard accessible. */
export function TreeView({ items, label, selected, expanded = [], onToggle, onSelect, onItemMenu }: {
  items: readonly TreeItem[]; label?: string; selected?: string;
  expanded?: readonly string[]; onToggle?(id: string): void; onSelect(id: string): void; onItemMenu?(id: string, x: number, y: number, trigger: HTMLButtonElement): void;
}) {
  const root = useRef<HTMLUListElement>(null);
  const open = new Set(expanded);
  function navigate(event: KeyboardEvent<HTMLButtonElement>, node: TreeItem, shown: boolean) {
    if (event.altKey || event.metaKey || event.ctrlKey || event.defaultPrevented) return;
    const row = event.currentTarget;
    const key = event.key;
    if (onItemMenu && !node.children && (key === "ContextMenu" || (event.shiftKey && key === "F10"))) {
      event.preventDefault();
      const rect = row.getBoundingClientRect();
      onItemMenu(node.id, rect.left + Math.min(16, rect.width), rect.bottom, row);
      return;
    }
    if (event.shiftKey || !root.current) return;
    if (key === "ArrowLeft" || key === "ArrowRight") {
      event.preventDefault();
      const towardChild = (key === "ArrowRight") !== (getComputedStyle(row).direction === "rtl");
      if (node.children && onToggle && shown !== towardChild) {
        onToggle(node.id);
      } else if (towardChild) {
        row.nextElementSibling?.querySelector("button")?.focus();
      } else {
        const list = row.closest("ul");
        if (list !== root.current) list?.parentElement?.querySelector<HTMLButtonElement>(":scope > button")?.focus();
      }
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(key)) return;
    event.preventDefault();
    // Collapsed branches aren't mounted. Focus moves without opening the file.
    const rows = Array.from(root.current.querySelectorAll<HTMLButtonElement>("li > button"));
    const index = key === "Home" ? 0 : key === "End" ? rows.length - 1
      : rows.indexOf(row) + (key === "ArrowDown" ? 1 : -1);
    rows[index]?.focus();
  }
  function render(nodes: readonly TreeItem[], top = false): ReactNode {
    return <ul ref={top ? root : undefined} className="duya-tree" aria-label={top ? label : undefined}>
      {nodes.map(node => {
        const canExpand = Boolean(node.children && onToggle);
        const shown = Boolean(node.children && (!canExpand || open.has(node.id)));
        return <li key={node.id}>
          <button type="button" aria-current={selected === node.id ? "true" : undefined}
            aria-expanded={canExpand ? shown : undefined}
            onContextMenu={onItemMenu && !node.children ? event => {
              event.preventDefault();
              onItemMenu(node.id, event.clientX, event.clientY, event.currentTarget);
            } : undefined}
            onKeyDown={event => navigate(event, node, shown)}
            onClick={() => canExpand ? onToggle?.(node.id) : onSelect(node.id)}>{node.label}</button>
          {shown && render(node.children ?? [])}
        </li>;
      })}
    </ul>;
  }
  return render(items, true);
}
