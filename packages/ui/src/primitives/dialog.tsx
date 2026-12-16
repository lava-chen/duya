import React, { useLayoutEffect, useId, useRef, type ReactNode } from "react";

import { Button } from "./button";
import { Icon } from "./icon";

export function Dialog({ title, onClose, children, className, leading, trailing, footer, closeLabel, closeDisabled }: {
  title: string; onClose(): void; children: ReactNode; className?: string; leading?: ReactNode; trailing?: ReactNode; footer?: ReactNode;
  closeLabel?: string; closeDisabled?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  // Close before React detaches the node so native dialog focus restoration runs.
  useLayoutEffect(() => {
    const el = ref.current;
    el?.showModal();
    const target = el?.querySelector<HTMLElement>("[data-duya-dialog-focus]");
    if (target && target.closest("dialog") === el) target.focus();
    return () => el?.close();
  }, []);
  const heading = <h2 id={id}>{title}</h2>;
  return <dialog ref={ref} className={className ? `duya-dialog ${className}` : "duya-dialog"} aria-labelledby={id}
    onCancel={event => {
      // React propagates cancel from nested dialogs even though native cancel does not bubble.
      if (event.target !== event.currentTarget) return;
      event.preventDefault();
      if (!closeDisabled) onClose();
    }}>
    {leading || trailing || closeLabel ? <header className="duya-dialog-header">
      {leading}{heading}{trailing}{closeLabel && <Button aria-label={closeLabel} className="duya-dialog-close"
        disabled={closeDisabled} onClick={onClose}><Icon name="close" size="sm" /></Button>}
    </header> : heading}
    {children}
    {footer && <footer className="duya-dialog-footer">{footer}</footer>}
  </dialog>;
}
