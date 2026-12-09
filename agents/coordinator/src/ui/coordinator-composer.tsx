import React, { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Icon } from "@duya/ui/primitives";
import styles from "./coordinator-composer.module.css";

interface CoordinatorComposerProps {
  value: string;
  onChange(value: string): void;
  onSubmit(text: string): void;
  label: string;
  submitLabel: string;
  placeholder?: string;
  leading?: ReactNode;
  model?: ReactNode;
  disabled?: boolean;
}

/** Mirrors Coding's compact/multiline layout without coupling the agent plugins. */
export function CoordinatorComposer({
  value, onChange, onSubmit, label, submitLabel, placeholder, leading, model, disabled,
}: CoordinatorComposerProps) {
  const textarea = useRef<HTMLTextAreaElement>(null);
  const measureField = useRef<HTMLTextAreaElement>(null);
  const leadingSlot = useRef<HTMLDivElement>(null);
  const trailing = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const [wraps, setWraps] = useState(false);
  const multiLine = value.includes("\n") || wraps;

  useLayoutEffect(() => {
    const field = textarea.current;
    const probe = measureField.current;
    const card = probe?.parentElement;
    const controls = trailing.current;
    if (!field || !probe || !card || !controls) return;
    const update = () => {
      const css = getComputedStyle(card);
      const px = (value: string) => Number.parseFloat(value) || 0;
      // Measure the compact width even in multiline mode to prevent oscillation.
      const width = card.clientWidth - px(css.paddingInlineStart) - px(css.paddingInlineEnd)
        - px(css.columnGap) * (leadingSlot.current ? 2 : 1)
        - (leadingSlot.current?.offsetWidth ?? 0) - controls.offsetWidth;
      probe.style.inlineSize = `${Math.max(1, width)}px`;
      setWraps(probe.scrollHeight > probe.clientHeight + 1);
      if (!globalThis.CSS?.supports?.("field-sizing", "content")) {
        field.style.blockSize = "auto";
        field.style.blockSize = `${field.scrollHeight}px`;
      }
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(card);
    observer.observe(controls);
    if (leadingSlot.current) observer.observe(leadingSlot.current);
    return () => observer.disconnect();
  }, [value, multiLine, Boolean(leading)]);

  const submit = () => {
    const text = value.trim();
    if (text && !disabled && !composing.current) onSubmit(text);
  };

  return <form className={styles.composer} data-variant={multiLine ? "multiline" : "compact"}
    onSubmit={event => { event.preventDefault(); submit(); }}>
    <div className={styles.card} data-with-leading={Boolean(leading)}>
      {leading && <div className={styles.leading} ref={leadingSlot}>{leading}</div>}
      <textarea ref={textarea} className={styles.field} rows={1} aria-label={label}
        placeholder={placeholder} value={value} disabled={disabled}
        onChange={event => onChange(event.currentTarget.value)}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        onBlur={() => { composing.current = false; }}
        onKeyDown={event => {
          if (event.key !== "Enter" || event.shiftKey || event.altKey || composing.current
              || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          event.preventDefault();
          if (!event.repeat) submit();
        }} />
      <div className={styles.trailing} ref={trailing}>{model}<button type="submit" aria-label={submitLabel} title={submitLabel}
        className={styles.send} disabled={disabled || !value.trim()}>
        <Icon name="send" />
      </button></div>
      <textarea ref={measureField} className={`${styles.field} ${styles.measureField}`}
        aria-hidden="true" tabIndex={-1} readOnly rows={1} value={value} />
    </div>
  </form>;
}
