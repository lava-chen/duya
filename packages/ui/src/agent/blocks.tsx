import React, { type ComponentPropsWithoutRef, type ReactNode } from "react";
import { Button } from "../primitives/button";
import { Select } from "../primitives/select";

export function CodeBlock({ children, className, ...props }: ComponentPropsWithoutRef<"pre">) {
  return <pre {...props} className={["duya-agent-code", className].filter(Boolean).join(" ")}><code>{children}</code></pre>;
}
export function MessageList({ children, ...props }: ComponentPropsWithoutRef<"div"> & { "data-duya-timeline"?: string }) {
  return <div {...props} className={["duya-message-list", props.className].filter(Boolean).join(" ")}>{children}</div>;
}
export function ThinkingBlock({ label, text, streaming }: { label: string; text: string; streaming?: boolean }) {
  return <details className="duya-thinking-block" key={streaming ? "stream" : "settled"} open={streaming || undefined}>
    <summary>{label}</summary><div>{text}</div>
  </details>;
}
export function ToolCallCard({ name, summary, status, children }: {
  name: string; summary?: string; status?: "pending" | "success" | "error"; children?: ReactNode;
}) {
  const heading = <><strong>{name}</strong>{summary && <span title={summary}>{summary}</span>}</>;
  return children == null
    ? <div className="duya-tool-card duya-tool-heading" data-status={status}>{heading}</div>
    : <details className="duya-tool-card" data-status={status} open={status === "error" || undefined}>
      <summary className="duya-tool-heading">{heading}</summary>{children}
    </details>;
}
export function DiffView({ patch, label }: { patch: string; label?: string }) {
  return <pre className="duya-agent-code duya-diff" aria-label={label}><code>
    {patch.split("\n").map((line, index, lines) => <span key={index}
      data-diff={line.startsWith("@@") ? "hunk" : /^(\+\+\+|---) /.test(line) ? "file"
        : line.startsWith("+") ? "add" : line.startsWith("-") ? "remove" : undefined}>{line}{index + 1 < lines.length ? "\n" : ""}</span>)}
  </code></pre>;
}
export function Composer({ value, onChange, onSubmit, onStop, label, submitLabel, stopLabel, placeholder, trailing, disabled }: {
  value: string; onChange(value: string): void; onSubmit(text: string): void; onStop?: () => void;
  label: string; submitLabel: string; stopLabel?: string; placeholder?: string; trailing?: ReactNode; disabled?: boolean;
}) {
  const submit = () => { if (!disabled && value.trim()) onSubmit(value.trim()); };
  return <form className="duya-composer" onSubmit={event => { event.preventDefault(); submit(); }}>
    <textarea rows={1} className="duya-input" aria-label={label} placeholder={placeholder} value={value} disabled={disabled}
      onChange={event => onChange(event.target.value)} onKeyDown={event => {
        if (event.key !== "Enter" || event.shiftKey || event.altKey || event.nativeEvent.isComposing) return;
        event.preventDefault();
        if (!event.repeat) submit();
      }} />
    {trailing}
    {onStop && stopLabel && <Button onClick={onStop}>{stopLabel}</Button>}
    <Button type="submit" disabled={disabled || !value.trim()}>{submitLabel}</Button>
  </form>;
}
export function ModelPicker({ value, options, onChange, label, placeholder, disabled }: {
  value: string; options: readonly { id: string; name: string; disabled?: boolean }[];
  onChange(value: string): void; label: string; placeholder?: string; disabled?: boolean;
}) {
  return <Select aria-label={label} value={value} onChange={event => onChange(event.target.value)} disabled={disabled}>
    {placeholder && <option value="" disabled>{placeholder}</option>}
    {options.map(option => <option key={option.id} value={option.id} disabled={option.disabled}>{option.name}</option>)}
  </Select>;
}

export function PlainTextMessage({ text }: { text: string }) {
  return <pre data-duya-markdown="plaintext-fallback" className="duya-plain-text">{text}</pre>;
}
