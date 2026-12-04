import React, { useEffect, useId, useRef, useState } from "react";
import { Icon, IconButton, type IconName } from "@duya/ui/primitives";
import styles from "./command-palette.module.css";

export type PaletteItem = { key: string; label: string; description: string; keywords?: string; icon: IconName; run(): void };

export function CommandPalette({ items, title, search, empty, closeLabel, onClose }: {
  items: readonly PaletteItem[]; title: string; search: string; empty: string; closeLabel: string; onClose(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const results = items.filter(item => tokens.every(token =>
    [item.label, item.description, item.keywords].some(value => value?.toLowerCase().includes(token))));
  const index = Math.min(selected, results.length - 1);
  const optionId = (position: number) => `${id}-${position}`;

  useEffect(() => {
    const node = dialog.current;
    const previous = node?.ownerDocument.activeElement;
    if (node?.showModal) node.showModal();
    else node?.setAttribute("open", "");
    input.current?.focus();
    return () => {
      node?.close?.();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  const move = (next: number) => {
    setSelected(next);
    list.current?.children[next]?.scrollIntoView?.({ block: "nearest" });
  };

  return <dialog ref={dialog} className={styles.palette} aria-label={title}
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault(); event.stopPropagation(); onClose();
      } else if (results.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        event.preventDefault();
        move((index + (event.key === "ArrowDown" ? 1 : -1) + results.length) % results.length);
      } else if (event.key === "Enter" && event.target === input.current && index >= 0) {
        event.preventDefault(); results[index].run();
      }
    }}>
    <header className={styles.search}>
      <Icon name="search" />
      <input ref={input} type="text" role="combobox" aria-label={search} placeholder={search} aria-controls={id}
        aria-expanded="true" aria-autocomplete="list" aria-activedescendant={index >= 0 ? optionId(index) : undefined}
        value={query} onChange={event => { setQuery(event.target.value); setSelected(0); }} />
      <IconButton icon="close" label={closeLabel} onClick={onClose} />
    </header>
    <div id={id} role="listbox" aria-label={title} ref={list} className={styles.results}>
      {results.map((item, position) => <button key={item.key} id={optionId(position)} type="button" tabIndex={-1}
        role="option" aria-selected={position === index} className={styles.row}
        onPointerMove={() => setSelected(position)} onClick={item.run}>
        <Icon name={item.icon} />
        <span className={styles.label}>{item.label}</span>
        <span className={styles.metadata}>{item.description}</span>
        {position === index && <kbd aria-hidden="true">↵</kbd>}
      </button>)}
    </div>
    {results.length === 0 && <div role="status" className={styles.empty}>{empty}</div>}
  </dialog>;
}
