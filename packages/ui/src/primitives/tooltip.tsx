import React, { useId, useState, type ReactNode } from "react";
import { autoUpdate, flip, FloatingPortal, offset, shift, useDismiss, useFloating, useFocus, useHover, useInteractions } from "@floating-ui/react";
import { overlayRoot } from "./overlay-root";

/** Hover and keyboard hint. The caller retains ownership of the focusable trigger. */
export function Tooltip({ text, children }: { text: string; children(id: string | undefined): ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const { refs, floatingStyles, context, elements, isPositioned } = useFloating({
    open, onOpenChange: setOpen, placement: "top", whileElementsMounted: autoUpdate,
    middleware: [offset(6), flip({ padding: 8 }), shift({ padding: 8 })],
  });
  const hover = useHover(context, { move: false, delay: { open: 350 } });
  const focus = useFocus(context);
  const dismiss = useDismiss(context);
  const { getReferenceProps, getFloatingProps } = useInteractions([hover, focus, dismiss]);
  const portalRoot = overlayRoot(elements.domReference)
    ?? elements.domReference?.closest<HTMLElement>("[data-duya-shell], [data-duya-workbench]");
  return <>
    <span className="duya-tooltip-trigger" ref={refs.setReference} {...getReferenceProps()}>{children(open ? id : undefined)}</span>
    {open && <FloatingPortal root={portalRoot ?? undefined}>
      <span id={id} role="tooltip" className="duya-tooltip" ref={refs.setFloating} style={{ ...floatingStyles, visibility: isPositioned ? undefined : "hidden" }} {...getFloatingProps()}>{text}</span>
    </FloatingPortal>}
  </>;
}
