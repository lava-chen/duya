import React, { type ReactNode } from "react";
export interface TreeItem {
  readonly id: string;
  readonly label: ReactNode;
  readonly children?: readonly TreeItem[];
}

/** A navigable nested list. Native buttons keep each item keyboard accessible. */
export function TreeView({ items, label, selected, expanded = [], onToggle, onSelect }: {
  items: readonly TreeItem[]; label?: string; selected?: string;
  expanded?: readonly string[]; onToggle?(id: string): void; onSelect(id: string): void;
}) {
  const open = new Set(expanded);
  function render(nodes: readonly TreeItem[], top = false): ReactNode {
    return <ul className="duya-tree" aria-label={top ? label : undefined}>
      {nodes.map(node => {
        const canExpand = Boolean(node.children && onToggle);
        const shown = Boolean(node.children && (!canExpand || open.has(node.id)));
        return <li key={node.id}>
          <button type="button" aria-current={selected === node.id ? "true" : undefined}
            aria-expanded={canExpand ? shown : undefined}
            onClick={() => canExpand ? onToggle?.(node.id) : onSelect(node.id)}>{node.label}</button>
          {shown && render(node.children ?? [])}
        </li>;
      })}
    </ul>;
  }
  return render(items, true);
}
