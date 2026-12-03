import React, { useState, type ComponentPropsWithoutRef } from "react";
import { autoUpdate, flip, FloatingFocusManager, FloatingPortal, offset, shift, useClick, useDismiss, useFloating, useFocus, useHover, useInteractions, useRole } from "@floating-ui/react";
import { Icon, type IconName } from "./icon";
import { overlayRoot } from "./overlay-root";

type IconButtonProps = Omit<ComponentPropsWithoutRef<"button">, "children" | "aria-label" | "title" | "className" | "style"> & {
  icon: IconName;
  label: string;
  shortcut?: readonly string[];
};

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
