import React, { createContext, useContext, useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef, type KeyboardEvent, type ReactNode } from "react";
import { autoUpdate, flip, FloatingFocusManager, FloatingPortal, offset, safePolygon, shift, size, useClick, useDismiss, useFloating, useFocus, useHover, useInteractions, useRole, type Placement } from "@floating-ui/react";
import { Icon, type IconName } from "./icon";
import { overlayRoot } from "./overlay-root";

/** Every menu row role, so arrow-key navigation also walks checkable items. */
const ITEM_SELECTOR = '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]';

function navigateMenu(event: KeyboardEvent<HTMLElement>) {
  const { key, currentTarget } = event;
  if (event.defaultPrevented || event.nativeEvent.isComposing) return;
  // Home/End edit the query; only vertical arrows leave the search field.
  if (event.target instanceof HTMLInputElement && (key === "Home" || key === "End")) return;
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(key)) return;
  const items = Array.from(currentTarget.querySelectorAll<HTMLButtonElement>(`:is(${ITEM_SELECTOR}):not(:disabled)`));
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

/** True when a click inside a menu should leave it open (checkable rows, submenu triggers). */
function keepsMenuOpen(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const item = target.closest(ITEM_SELECTOR);
  return Boolean(item?.hasAttribute("data-menu-keep-open"));
}

/** Lets a portaled submenu dismiss the menu that owns it. */
const MenuCloseContext = createContext<() => void>(() => {});

/** A menu of actions with collision-aware positioning and managed focus. */
export function Menu({ label, icon = "more", placement = "top-start", children, trigger, triggerClassName, panelClassName, anchor, onOpenChange }: {
  label: string; icon?: IconName; placement?: Placement; children: ReactNode;
  /** Replaces the default icon trigger, e.g. a text button showing the current value. */
  trigger?: ReactNode; triggerClassName?: string; panelClassName?: string;
  /** Align the popup with a wider surface while keeping the trigger focusable. */
  anchor?: HTMLElement | null;
  onOpenChange?: (open: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  // A portaled row can close through both its submenu and its parent.
  const openRef = useRef(false);
  const changeOpen = (value: boolean) => {
    if (openRef.current === value) return;
    openRef.current = value;
    setOpen(value);
    onOpenChange?.(value);
  };
  const { refs, floatingStyles, context, elements, isPositioned } = useFloating({
    open,
    onOpenChange: changeOpen,
    placement,
    whileElementsMounted: autoUpdate,
    middleware: [
      offset(anchor ? 8 : 4), flip({ padding: 12 }), shift({ padding: 12 }),
      size({ padding: 12, apply({ availableHeight, availableWidth, rects, elements }) {
        Object.assign(elements.floating.style, {
          maxHeight: `${Math.max(0, availableHeight)}px`,
          width: anchor ? `${Math.min(availableWidth, rects.reference.width)}px` : "",
        });
      } }),
    ],
  });
  const hadAnchor = useRef(false);
  const { setPositionReference, setReference, domReference } = refs;
  useLayoutEffect(() => {
    // Setting a null position reference clears Floating UI's measured trigger as well.
    if (anchor) {
      setPositionReference(anchor);
    } else if (hadAnchor.current) {
      setPositionReference(null);
      setReference(domReference.current);
    }
    hadAnchor.current = Boolean(anchor);
  }, [anchor, domReference, setPositionReference, setReference]);
  const click = useClick(context);
  const dismiss = useDismiss(context);
  const role = useRole(context, { role: "menu" });
  const { getReferenceProps, getFloatingProps } = useInteractions([click, dismiss, role]);
  const onDialogEscape = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape" && open && elements.domReference?.closest("dialog[open]")) {
      // Stop the native dialog cancel while the nested menu owns Escape.
      event.preventDefault();
      changeOpen(false);
    }
  };
  const menuProps = getFloatingProps({
    "aria-label": label,
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => { onDialogEscape(event); navigateMenu(event); },
    onClick: (event: React.MouseEvent) => {
      if (!keepsMenuOpen(event.target)) changeOpen(false);
    },
  });

  return <>
    <button {...getReferenceProps({ onKeyDown: onDialogEscape })} ref={refs.setReference} type="button"
      className={triggerClassName ?? "duya-icon-button"}
      data-duya-role="icon-button" aria-label={label} aria-expanded={open} title={trigger ? undefined : label}>
      {trigger ?? <Icon name={icon} />}
    </button>
    {open && <FloatingPortal root={overlayRoot(elements.domReference) ?? undefined}>
      <FloatingFocusManager context={context} modal={false}>
        <div {...menuProps} ref={refs.setFloating} style={{ ...floatingStyles, visibility: isPositioned ? undefined : "hidden" }} className={panelClassName ? `duya-menu ${panelClassName}` : "duya-menu"} data-duya-role="menu">
          <MenuCloseContext.Provider value={() => changeOpen(false)}>{children}</MenuCloseContext.Provider>
        </div>
      </FloatingFocusManager>
    </FloatingPortal>}
  </>;
}

/** Pointer- or keyboard-anchored action list using the same visuals as Menu. */
export function ContextMenu({ label, x, y, trigger, onClose, children }: {
  label: string; x: number; y: number; trigger: HTMLElement; onClose(): void; children: ReactNode;
}) {
  const { refs, context, floatingStyles, isPositioned } = useFloating({
    open: true, onOpenChange: open => { if (!open) onClose(); },
    strategy: "fixed", placement: "bottom-start",
    middleware: [flip({ padding: 8 }), shift({ padding: 8 })],
    whileElementsMounted: autoUpdate,
  });
  const { setReference, setPositionReference } = refs;
  useLayoutEffect(() => {
    setReference(trigger);
    setPositionReference({ contextElement: trigger, getBoundingClientRect: () => new DOMRect(x, y, 0, 0) });
  }, [trigger, x, y, setReference, setPositionReference]);
  const dismiss = useDismiss(context, { ancestorScroll: true });
  const role = useRole(context, { role: "menu" });
  const { getFloatingProps } = useInteractions([dismiss, role]);
  return <FloatingPortal root={overlayRoot(trigger) ?? undefined}>
    <FloatingFocusManager context={context} modal={false}>
      <div {...getFloatingProps({ "aria-label": label, onKeyDown: navigateMenu,
        onClick: event => { if (!keepsMenuOpen(event.target)) onClose(); } })}
        ref={refs.setFloating} style={{ ...floatingStyles, visibility: isPositioned ? undefined : "hidden" }}
        className="duya-menu" data-duya-role="menu">
        <MenuCloseContext.Provider value={onClose}>{children}</MenuCloseContext.Provider>
      </div>
    </FloatingFocusManager>
  </FloatingPortal>;
}

type MenuItemProps = Omit<ComponentPropsWithoutRef<"button">, "className" | "style"> & {
  icon?: IconName;
  leading?: ReactNode;
  shortcut?: string;
  /** Renders a trailing check and exposes the row as a checkable menu item. */
  checked?: boolean;
  /** Keeps the owning menu open so multi-select filters can be toggled in place. */
  keepOpen?: boolean;
};

export function MenuItem({ children, icon, leading, shortcut, checked, keepOpen, ...props }: MenuItemProps) {
  const checkable = checked !== undefined;
  return <button {...props} type={props.type ?? "button"}
    role={checkable ? "menuitemcheckbox" : "menuitem"} aria-checked={checkable ? checked : undefined}
    className="duya-menu-item" data-duya-role="menu-item" data-menu-keep-open={keepOpen || undefined}>
    {leading ?? (icon && <Icon name={icon} />)}
    <span className="duya-menu-label">{children}</span>
    {shortcut && <kbd>{shortcut}</kbd>}
    {checked && <Icon name="check" />}
  </button>;
}

/** A row that opens a nested menu on hover, click, or ArrowRight. */
export function MenuSubmenu({ label, icon, value, placement = "right-start", selected, disabled, title, children }: {
  label: string; icon?: IconName; /** Current selection, shown muted before the chevron. */
  value?: ReactNode; placement?: Placement; selected?: boolean; disabled?: boolean; title?: string; children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const focusOnOpen = useRef(false);
  const { refs, floatingStyles, context, elements, isPositioned } = useFloating({
    open,
    onOpenChange: setOpen,
    placement,
    whileElementsMounted: autoUpdate,
    middleware: [offset(4), flip({ padding: 12 }), shift({ padding: 12 })],
  });
  useLayoutEffect(() => {
    if (isPositioned && focusOnOpen.current) {
      focusOnOpen.current = false;
      elements.floating?.querySelector<HTMLButtonElement>(`:is(${ITEM_SELECTOR}):not(:disabled)`)?.focus();
    }
  }, [isPositioned, elements.floating]);
  const hover = useHover(context, { handleClose: safePolygon(), delay: { open: 120, close: 130 } });
  const click = useClick(context);
  const dismiss = useDismiss(context);
  const role = useRole(context, { role: "menu" });
  const { getReferenceProps, getFloatingProps } = useInteractions([hover, click, dismiss, role]);
  const closeParent = useContext(MenuCloseContext);
  const closeAll = () => {
    setOpen(false);
    closeParent();
  };

  return <>
    <button {...getReferenceProps()} ref={refs.setReference} type="button" role="menuitem"
      className="duya-menu-item" data-duya-role="menu-item" data-menu-keep-open
      aria-haspopup="menu" aria-expanded={open} aria-current={selected || undefined} disabled={disabled} title={title}
      onKeyDown={(event: KeyboardEvent<HTMLButtonElement>) => {
        if (event.key === "ArrowRight") {
          event.preventDefault();
          if (isPositioned) {
            elements.floating?.querySelector<HTMLButtonElement>(`:is(${ITEM_SELECTOR}):not(:disabled)`)?.focus();
          } else {
            focusOnOpen.current = true;
            setOpen(true);
          }
        }
      }}>
      {icon && <Icon name={icon} />}
      <span className="duya-menu-label">{label}</span>
      {value && <span className="duya-menu-value">{value}</span>}
      {selected && <Icon name="check" size="sm" />}
      <Icon name="chevron" size="sm" />
    </button>
    {open && <FloatingPortal root={overlayRoot(elements.domReference) ?? undefined}>
      <div {...getFloatingProps({
        "aria-label": label,
        onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
          if (event.key === "ArrowLeft") {
            event.preventDefault();
            event.stopPropagation();
            if (elements.domReference instanceof HTMLElement) elements.domReference.focus();
            setOpen(false);
            return;
          }
          event.stopPropagation();
          navigateMenu(event);
        },
        onClick: (event: React.MouseEvent) => {
          if (!keepsMenuOpen(event.target)) closeAll();
        },
      })}
        ref={refs.setFloating} style={{ ...floatingStyles, visibility: isPositioned ? undefined : "hidden" }} className="duya-menu" data-duya-role="menu">
        <MenuCloseContext.Provider value={closeAll}>{children}</MenuCloseContext.Provider>
      </div>
    </FloatingPortal>}
  </>;
}

export function MenuSeparator() {
  return <div className="duya-menu-separator" role="separator" />;
}

/** Non-interactive heading that groups the rows below it. */
export function MenuSectionLabel({ children }: { children: ReactNode }) {
  return <div className="duya-menu-section">{children}</div>;
}

/**
 * Filter field for long menus. It stays a normal input: arrow keys still walk the
 * rows below, and a click inside it must not dismiss the menu.
 */
export function MenuSearch({ value, onChange, placeholder, label, showIcon, className }: {
  showIcon?: boolean; className?: string; value: string; onChange(value: string): void; placeholder?: string; label: string;
}) {
  return <div className={className ? `duya-menu-search ${className}` : "duya-menu-search"}>
    {showIcon && <Icon name="search" />}
    <input type="search" value={value} autoFocus aria-label={label} placeholder={placeholder}
      onChange={event => onChange(event.target.value)}
      onClick={event => event.stopPropagation()} />
  </div>;
}
