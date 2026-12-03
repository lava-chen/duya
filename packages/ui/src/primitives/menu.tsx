import React, { useState, type ComponentPropsWithoutRef, type KeyboardEvent, type ReactNode } from "react";
import { autoUpdate, flip, FloatingFocusManager, FloatingPortal, offset, shift, useClick, useDismiss, useFloating, useFocus, useHover, useInteractions, useRole } from "@floating-ui/react";
import { Icon, type IconName } from "./icon";
import { overlayRoot } from "./overlay-root";

function navigateMenu(event: KeyboardEvent<HTMLElement>) {
  const { key, currentTarget } = event;
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(key)) return;
  const items = Array.from(currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'));
  if (!items.length) return;

  event.preventDefault();
  const current = items.findIndex(item => item === currentTarget.ownerDocument.activeElement);
  if (key === "Home" || (key === "ArrowDown" && current === -1)) {
    items[0].focus();
  } else if (key === "End" || (key === "ArrowUp" && current === -1)) {
    items[items.length - 1].focus();
  } else {
    const direction = key === "ArrowDown" ? 1 : -1;
    items[(current + direction + items.length) % items.length].focus();
  }
}

/** A menu of actions with collision-aware positioning and managed focus. */
export function Menu({ label, icon = "more", children }: { label: string; icon?: IconName; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const { refs, floatingStyles, context, elements } = useFloating({
    open,
    onOpenChange: setOpen,
    placement: "top-start",
    whileElementsMounted: autoUpdate,
    middleware: [offset(4), flip({ padding: 12 }), shift({ padding: 12 })],
  });
  const click = useClick(context);
  const dismiss = useDismiss(context);
  const role = useRole(context, { role: "menu" });
  const { getReferenceProps, getFloatingProps } = useInteractions([click, dismiss, role]);
  const menuProps = getFloatingProps({
    "aria-label": label,
    onKeyDown: navigateMenu,
    onClick: event => {
      if (event.target instanceof Element && event.target.closest('[role="menuitem"]')) setOpen(false);
    },
  });

  return <>
    <button {...getReferenceProps()} ref={refs.setReference} type="button" className="duya-icon-button"
      data-duya-role="icon-button" aria-label={label} title={label}><Icon name={icon} /></button>
    {open && <FloatingPortal root={overlayRoot(elements.reference) ?? undefined}>
      <FloatingFocusManager context={context} modal={false}>
        <div {...menuProps} ref={refs.setFloating} style={floatingStyles} className="duya-menu" data-duya-role="menu">
          {children}
        </div>
      </FloatingFocusManager>
    </FloatingPortal>}
  </>;
}

type MenuItemProps = Omit<ComponentPropsWithoutRef<"button">, "className" | "style"> & {
  icon?: IconName;
  shortcut?: string;
};

export function MenuItem({ children, icon, shortcut, ...props }: MenuItemProps) {
  return <button {...props} type={props.type ?? "button"} role="menuitem" className="duya-menu-item" data-duya-role="menu-item">
    {icon && <Icon name={icon} />}
    <span className="duya-menu-label">{children}</span>
    {shortcut && <kbd>{shortcut}</kbd>}
  </button>;
}
