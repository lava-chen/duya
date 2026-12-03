import React, { useState, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { Archive, ArrowLeft, ChevronRight, ChevronsLeftRight, Box, Cpu, Filter, FolderPlus, LayoutGrid, MoreHorizontal, PanelLeft, Pin, Plus, Search, Server, Settings, SunMoon } from "lucide-react";
import { autoUpdate, flip, FloatingFocusManager, FloatingPortal, offset, shift, useClick, useDismiss, useFloating, useFocus, useHover, useInteractions, useRole } from "@floating-ui/react";

const icons = {
  appearance: SunMoon, archive: Archive, back: ArrowLeft, chevron: ChevronRight,
  coding: ChevronsLeftRight, filter: Filter, folderPlus: FolderPlus, forward: ChevronRight,
  hub: LayoutGrid, kernel: Server, models: Cpu, more: MoreHorizontal, panel: PanelLeft,
  pin: Pin, plugin: Box, plus: Plus, search: Search, settings: Settings,
};
export type IconName = keyof typeof icons;
export function Icon({ name, size = "md" }: { name: IconName; size?: "sm" | "md" }) {
  const Glyph = icons[name];
  return <Glyph aria-hidden="true" className={`duya-icon duya-icon--${size}`} strokeWidth={1.5} />;
}

type IconButtonProps = Omit<ComponentPropsWithoutRef<"button">, "children" | "aria-label" | "title" | "className" | "style"> & {
  icon: IconName;
  label: string;
  shortcut?: readonly string[];
};

function overlayRoot(reference: unknown) {
  return reference instanceof Element ? reference.closest("[data-theme]") as HTMLElement | null : null;
}

export function IconButton({ icon, label, shortcut, ...props }: IconButtonProps) {
  const [open, setOpen] = useState(false);
  const { refs, floatingStyles, context, elements } = useFloating({
    open, onOpenChange: setOpen, placement: "bottom", whileElementsMounted: autoUpdate,
    middleware: [offset(6), flip({ padding: 12 }), shift({ padding: 12 })],
  });
  const hover = useHover(context, { move: false, delay: { open: 350 } });
  const focus = useFocus(context);
  const dismiss = useDismiss(context);
  const role = useRole(context, { role: "tooltip" });
  const { getReferenceProps, getFloatingProps } = useInteractions([hover, focus, dismiss, role]);
  return <>
    <button {...getReferenceProps(props)} ref={refs.setReference} type={props.type ?? "button"}
      className="duya-icon-button" data-duya-role="icon-button" aria-label={label}><Icon name={icon} /></button>
    {open && !props.disabled && <FloatingPortal root={overlayRoot(elements.reference) ?? undefined}>
      <div {...getFloatingProps()} ref={refs.setFloating} className="duya-tooltip" style={floatingStyles}>
        <span>{label}</span>
        {shortcut?.map((key, index) => <kbd key={index}>{key}</kbd>)}
      </div>
    </FloatingPortal>}
  </>;
}

export function ActionCell({ children }: { children?: ReactNode }) {
  return <span className="duya-action-cell" data-duya-role="action-cell">{children}</span>;
}
export function TrailingSlots({ children }: { children: ReactNode }) {
  return <span className="duya-trailing-slots">{children}</span>;
}
export function ListSectionHeader({ children, trailing }: { children: ReactNode; trailing?: ReactNode }) {
  return <div className="duya-list-line duya-list-heading" data-duya-role="section-header"><span className="duya-list-label">{children}</span>{trailing}</div>;
}
export function ListRow({ children, trailing, selected = false }: { children: ReactNode; trailing?: ReactNode; selected?: boolean }) {
  return <div className="duya-list-line duya-list-row" data-duya-role="list-row" data-selected={selected || undefined}><span className="duya-list-label">{children}</span>{trailing}</div>;
}

/** A menu of actions with collision-aware positioning and managed focus. */
export function Menu({ label, icon = "more", children }: { label: string; icon?: IconName; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const { refs, floatingStyles, context, elements } = useFloating({ open, onOpenChange: setOpen, placement: "top-start", whileElementsMounted: autoUpdate, middleware: [offset(4), flip({ padding: 12 }), shift({ padding: 12 })] });
  const click = useClick(context);
  const dismiss = useDismiss(context);
  const role = useRole(context, { role: "menu" });
  const { getReferenceProps, getFloatingProps } = useInteractions([click, dismiss, role]);
  return <><button ref={refs.setReference} {...getReferenceProps()} type="button" className="duya-icon-button" data-duya-role="icon-button" aria-label={label} title={label}><Icon name={icon} /></button>
    {open && <FloatingPortal root={overlayRoot(elements.reference) ?? undefined}><FloatingFocusManager context={context} modal={false}><div ref={refs.setFloating} style={floatingStyles} className="duya-menu" data-duya-role="menu" {...getFloatingProps({ onKeyDown: event => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return;
      const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'));
      if (!items.length) return;
      event.preventDefault();
      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      const index = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (current + (event.key === "ArrowDown" ? 1 : -1) + items.length + (current < 0 && event.key === "ArrowUp" ? 1 : 0)) % items.length;
      items[index]?.focus();
    }, onClick: event => { if ((event.target as HTMLElement).closest('[role="menuitem"]')) setOpen(false); } })}>{children}</div></FloatingFocusManager></FloatingPortal>}</>;
}
export function MenuItem({ children, icon, shortcut, ...props }: Omit<ComponentPropsWithoutRef<"button">, "className" | "style"> & { icon?: IconName; shortcut?: string }) {
  return <button {...props} type={props.type ?? "button"} role="menuitem" className="duya-menu-item" data-duya-role="menu-item">{icon && <Icon name={icon} />}<span className="duya-menu-label">{children}</span>{shortcut && <kbd>{shortcut}</kbd>}</button>;
}
