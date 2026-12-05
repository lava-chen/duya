import React, { useEffect, useId, useRef, type ReactNode } from "react";

export function Dialog({ title, onClose, children, className, leading, trailing }: {
  title: string; onClose(): void; children: ReactNode; className?: string; leading?: ReactNode; trailing?: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const el = ref.current;
    el?.showModal();
    el?.querySelector<HTMLElement>("[data-duya-dialog-focus]")?.focus();
    return () => el?.close();
  }, []);
  const heading = <h2 id={id}>{title}</h2>;
  return <dialog ref={ref} className={className ? `duya-dialog ${className}` : "duya-dialog"} aria-labelledby={id}
    onCancel={event => { event.preventDefault(); onClose(); }}>
    {leading || trailing ? <header className="duya-dialog-header">
      {leading}{heading}{trailing}
    </header> : heading}
    {children}
  </dialog>;
}
