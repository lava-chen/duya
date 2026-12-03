import React, { useEffect, useId, useRef, type ComponentPropsWithoutRef, type ReactNode } from "react";

const classes = (base: string, name?: string) => name ? `${base} ${name}` : base;

export function Button({ type = "button", className, ...props }: ComponentPropsWithoutRef<"button">) {
  return <button type={type} className={classes("duya-button", className)} {...props} />;
}
export function Input({ className, ...props }: ComponentPropsWithoutRef<"input">) {
  return <input className={classes("duya-input", className)} {...props} />;
}
export function Select({ className, ...props }: ComponentPropsWithoutRef<"select">) {
  return <select className={classes("duya-select", className)} {...props} />;
}
export function Switch({ className, ...props }: Omit<ComponentPropsWithoutRef<"input">, "role" | "type">) {
  return <input {...props} role="switch" type="checkbox" className={classes("duya-settings-switch", className)} />;
}
export function Dialog({ title, onClose, children }: { title: string; onClose(): void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const el = ref.current;
    el?.showModal();
    return () => el?.close();
  }, []);
  return <dialog ref={ref} className="duya-dialog" aria-labelledby={id}
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <h2 id={id}>{title}</h2>
    {children}
  </dialog>;
}

