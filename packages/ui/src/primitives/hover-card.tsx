import React, { useId, useState, type HTMLAttributes, type ReactNode } from "react";
import { autoUpdate, flip, FloatingPortal, hide, offset, safePolygon, shift, useDismiss, useFloating, useFocus, useHover, useInteractions } from "@floating-ui/react";
import { Icon, type IconName } from "./icon";
import { overlayRoot } from "./overlay-root";

export type HoverCardDetail = { icon: IconName; text: string; secondary?: string; key?: string; tone?: "open" | "draft" | "closed" | "merged" };

/** Context for a focusable row without interrupting its click or quick actions. */
export function HoverCard({ title, details = [], children, disabled, ...props }: Omit<HTMLAttributes<HTMLDivElement>, "children"> & {
  title: string;
  details?: readonly HoverCardDetail[];
  disabled?: boolean;
  children(descriptionId: string | undefined): ReactNode;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const { refs, elements, floatingStyles, context, isPositioned, middlewareData } = useFloating({
    open, onOpenChange: setOpen, placement: "right-start", strategy: "fixed", whileElementsMounted: autoUpdate,
    middleware: [offset(6), flip({ padding: 8 }), shift({ padding: 8 }), hide()],
  });
  const hover = useHover(context, { move: false, delay: { open: 350, close: 100 }, handleClose: safePolygon() });
  const focus = useFocus(context);
  const dismiss = useDismiss(context);
  const { getReferenceProps, getFloatingProps } = useInteractions([hover, focus, dismiss]);
  const visible = open && !middlewareData.hide?.referenceHidden;
  if (disabled) return <div {...props}>{children(undefined)}</div>;

  return <>
    <div {...getReferenceProps(props)} ref={refs.setReference}>{children(visible ? id : undefined)}</div>
    {open && <FloatingPortal root={overlayRoot(elements.domReference) ?? undefined}>
      <div {...getFloatingProps()} ref={refs.setFloating} id={id} role="tooltip" className="duya-hover-card"
        style={{ ...floatingStyles, visibility: visible && isPositioned ? undefined : "hidden" }}>
        <strong>{title}</strong>
        {details.map(({ icon, text, secondary, key, tone }) => <div key={key ?? icon} className="duya-hover-card-detail" data-pr-state={tone}>
          <Icon name={icon} size="sm" /><span>{text}{secondary && <small>{secondary}</small>}</span>
        </div>)}
      </div>
    </FloatingPortal>}
  </>;
}
