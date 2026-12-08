import React, { useLayoutEffect, useRef, useState } from "react";
import { Icon } from "@duya/ui/primitives";
import styles from "./coordinator-composer.module.css";

interface CoordinatorComposerProps {
  value: string;
  onChange(value: string): void;
  onSubmit(text: string): void;
  label: string;
  submitLabel: string;
  placeholder?: string;
  disabled?: boolean;
}

/** Mirrors Coding's compact/multiline layout without coupling the agent plugins. */
export function CoordinatorComposer({
  value, onChange, onSubmit, label, submitLabel, placeholder, disabled,
}: CoordinatorComposerProps) {
  const textarea = useRef<HTMLTextAreaElement>(null);
  const measureField = useRef<HTMLTextAreaElement>(null);
  const sendButton = useRef<HTMLButtonElement>(null);
  const composing = useRef(false);
  const [wraps, setWraps] = useState(false);
  const multiLine = value.includes("\n") || wraps;

  useLayoutEffect(() => {
    const field = textarea.current;
    const probe = measureField.current;
    const card = probe?.parentElement;
    const button = sendButton.current;
    if (!field || !probe || !card || !button) return;
    const update = () => {
      const css = getComputedStyle(card);
      const px = (value: string) => Number.parseFloat(value) || 0;
      // Measure the compact width even in multiline mode to prevent oscillation.
      const width = card.clientWidth - px(css.paddingInlineStart) - px(css.paddingInlineEnd)
        - px(css.columnGap) - button.offsetWidth;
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
    observer.observe(button);
    return () => observer.disconnect();
  }, [value, multiLine]);

  const submit = () => {
    const text = value.trim();
    if (text && !disabled && !composing.current) onSubmit(text);
  };

  return <form className={styles.composer} data-variant={multiLine ? "multiline" : "compact"}
    onSubmit={event => { event.preventDefault(); submit(); }}>
    <div className={styles.card}>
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
      <button ref={sendButton} type="submit" aria-label={submitLabel} title={submitLabel}
        className={styles.send} disabled={disabled || !value.trim()}>
        <Icon name="send" />
      </button>
      <textarea ref={measureField} className={`${styles.field} ${styles.measureField}`}
        aria-hidden="true" tabIndex={-1} readOnly rows={1} value={value} />
    </div>
  </form>;
}
