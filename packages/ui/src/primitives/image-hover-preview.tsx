import React, { useEffect, useId, useState, type ReactNode } from "react";
import {
  autoUpdate,
  flip,
  FloatingPortal,
  hide,
  offset,
  shift,
  useDismiss,
  useFloating,
  useFocus,
  useHover,
  useInteractions,
} from "@floating-ui/react";
import { overlayRoot } from "./overlay-root";

export interface ImageHoverPreviewProps {
  src?: string;
  alt: string;
  label?: ReactNode;
  meta?: ReactNode;
  disabled?: boolean;
  placement?: "top" | "top-start" | "top-end" | "bottom" | "bottom-start" | "bottom-end";
  children(descriptionId: string | undefined): ReactNode;
}

/** Floating image preview card shown on hover/focus without interrupting clicks. */
export function ImageHoverPreview({
  src,
  alt,
  label,
  meta,
  disabled,
  placement = "top-end",
  children,
}: ImageHoverPreviewProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const active = !disabled && Boolean(src);

  useEffect(() => {
    if (!active) setOpen(false);
  }, [active]);

  const { refs, elements, floatingStyles, context, isPositioned, middlewareData } = useFloating({
    open,
    onOpenChange: setOpen,
    placement,
    strategy: "fixed",
    whileElementsMounted: autoUpdate,
    middleware: [offset(8), flip({ padding: 12 }), shift({ padding: 12 }), hide()],
  });
  const hover = useHover(context, { enabled: active, move: false, delay: { open: 120, close: 80 } });
  const focus = useFocus(context, { enabled: active });
  const dismiss = useDismiss(context, { enabled: active });
  const { getReferenceProps, getFloatingProps } = useInteractions([hover, focus, dismiss]);
  const visible = active && open && !middlewareData.hide?.referenceHidden;
  const portalRoot = overlayRoot(elements.domReference)
    ?? elements.domReference?.closest<HTMLElement>("[data-duya-shell], [data-duya-workbench]");

  return <>
    <span className="duya-image-hover-trigger" ref={refs.setReference} {...(active ? getReferenceProps() : undefined)}>
      {children(visible ? id : undefined)}
    </span>
    {active && open && <FloatingPortal root={portalRoot ?? undefined}>
      <div
        {...getFloatingProps()}
        ref={refs.setFloating}
        id={id}
        role="tooltip"
        className="duya-image-hover-card"
        style={{ ...floatingStyles, visibility: visible && isPositioned ? undefined : "hidden" }}
      >
        <div className="duya-image-hover-media">
          <img src={src} alt={alt} draggable={false} />
        </div>
        {(label != null || meta != null) && <div className="duya-image-hover-footer">
          <span className="duya-image-hover-label">{label}</span>
          {meta != null && <span className="duya-image-hover-meta">{meta}</span>}
        </div>}
      </div>
    </FloatingPortal>}
  </>;
}
