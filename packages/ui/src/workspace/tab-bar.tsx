import React, { useId, type ReactNode } from "react";
type Tab = { id: string; label: ReactNode; disabled?: boolean; panelId?: string };

export function TabBar({ label, items, selected, onSelect }: {
  label: string; items: readonly Tab[]; selected: string; onSelect(id: string): void;
}) {
  const rootId = useId();
  const available = items.filter(item => !item.disabled);
  const tabStop = available.find(item => item.id === selected) ?? available[0];
  return <div role="tablist" aria-label={label} className="duya-tab-bar">
    {items.map(tab => <button type="button" key={tab.id} id={`${rootId}-${tab.id}`} role="tab"
      aria-selected={selected === tab.id} aria-controls={tab.panelId} disabled={tab.disabled}
      tabIndex={tabStop?.id === tab.id ? 0 : -1} onClick={() => onSelect(tab.id)} onKeyDown={event => {
        if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
        const index = available.findIndex(item => item.id === tab.id);
        const key = event.key;
        const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
        const arrow = key === "ArrowLeft" ? (rtl ? 1 : -1) : key === "ArrowRight" ? (rtl ? -1 : 1) : 0;
        const next = key === "Home" ? available[0] : key === "End" ? available.at(-1)
          : arrow ? available[(index + arrow + available.length) % available.length] : undefined;
        if (!next) return;
        event.preventDefault();
        if (next.id === tab.id) return;
        event.currentTarget.ownerDocument.getElementById(`${rootId}-${next.id}`)?.focus();
        onSelect(next.id);
      }}>{tab.label}</button>)}
  </div>;
}
