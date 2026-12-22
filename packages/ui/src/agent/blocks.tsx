import React, { useEffect, useRef, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { Icon, type IconName } from "../primitives/icon";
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

/** A single silent tool-call row: icon, label, dimmed summary, no card chrome. */
export function ToolTimelineItem({ icon, label, summary, status, statusLabel, meta, children, defaultOpen }: {
  icon?: IconName; label: string; summary?: string; status?: "pending" | "success" | "error";
  statusLabel?: string; meta?: ReactNode; children?: ReactNode; defaultOpen?: boolean;
}) {
  const head = <>
    <span className="duya-tool-item-icon">{icon ? <Icon name={icon} size="sm" /> : null}</span>
    <span className="duya-tool-item-label">{label}</span>
    {summary ? <span className="duya-tool-item-summary" title={summary}>{summary}</span> : null}
    {meta}
    {statusLabel && <span className="duya-tool-item-status">{statusLabel}</span>}
  </>;
  return children == null
    ? <div className="duya-tool-item" data-status={status}>{head}</div>
    : <details className="duya-tool-item" data-status={status} open={defaultOpen ?? (status === "error" || undefined)}>
      <summary>{head}</summary>
      <div className="duya-tool-item-body">{children}</div>
    </details>;
}

/** Collapsible run of tool-call rows, collapsed to a one-line digest by default. */
export function ToolTimelineGroup({ summary, meta, trailing, children, defaultOpen = false }: {
  summary: string; meta?: ReactNode; trailing?: ReactNode; children: ReactNode; defaultOpen?: boolean;
}) {
  return <details className="duya-tool-group" open={defaultOpen || undefined}>
    <summary>{summary && <span>{summary}</span>}{meta}<Icon name="chevronDown" size="sm" className="duya-tool-group-chevron" />{trailing}</summary>
    <div className="duya-tool-group-body">{children}</div>
  </details>;
}

/** Inline file reference rendered as a lightweight rounded badge. */
export function FileBadge({ path, label }: { path: string; label?: string }) {
  const name = label ?? path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
  return <span className="duya-file-badge" title={path}><Icon name="file" size="sm" />{name}</span>;
}

export function DiffView({ patch, label }: { patch: string; label?: string }) {
  return <pre className="duya-agent-code duya-diff" aria-label={label}><code>
    {patch.split("\n").map((line, index, lines) => <span key={index}
      data-diff={line.startsWith("@@") ? "hunk" : /^(\+\+\+|---) /.test(line) ? "file"
        : line.startsWith("+") ? "add" : line.startsWith("-") ? "remove" : undefined}>{line}{index + 1 < lines.length ? "\n" : ""}</span>)}
  </code></pre>;
}

export interface ComposerProps {
  value: string;
  onChange(value: string): void;
  onSubmit(text: string): void;
  onStop?: () => void;
  label: string;
  submitLabel: string;
  stopLabel?: string;
  placeholder?: string;
  /** Leading slot of the action bar, e.g. the attach button. */
  leading?: ReactNode;
  /** Trailing slot of the action bar, placed before the send/stop button. */
  trailing?: ReactNode;
  /** Floating pills rendered above the card. */
  above?: ReactNode;
  /** Meta row rendered below the card, e.g. branch and environment. */
  below?: ReactNode;
  disabled?: boolean;
}

/** Floating rounded composer card: borderless auto-growing textarea plus an action bar. */
export function Composer({ value, onChange, onSubmit, onStop, label, submitLabel, stopLabel, placeholder, leading, trailing, above, below, disabled }: ComposerProps) {
  const textarea = useRef<HTMLTextAreaElement>(null);
  const submit = () => { if (!disabled && value.trim()) onSubmit(value.trim()); };
  // The textarea owns its height so the native resize handle never appears.
  useEffect(() => {
    const node = textarea.current;
    if (!node) return;
    node.style.blockSize = "auto";
    node.style.blockSize = `${node.scrollHeight}px`;
  }, [value]);
  const running = Boolean(onStop && stopLabel);
  return <form className="duya-composer" onSubmit={event => { event.preventDefault(); submit(); }}>
    {above ? <div className="duya-composer-above">{above}</div> : null}
    <div className="duya-composer-card">
      <textarea ref={textarea} rows={1} aria-label={label} placeholder={placeholder} value={value} disabled={disabled}
        onChange={event => onChange(event.target.value)} onKeyDown={event => {
          if (event.key !== "Enter" || event.shiftKey || event.altKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          if (!event.repeat) submit();
        }} />
      <div className="duya-composer-actions">
        <div className="duya-composer-slot">{leading}</div>
        <div className="duya-composer-slot">
          {trailing}
          {running && <button type="button" className="duya-composer-send" data-variant="stop" aria-label={stopLabel} onClick={onStop}><Icon name="stop" /></button>}
          <button type="submit" className="duya-composer-send" aria-label={submitLabel} disabled={disabled || !value.trim()}><Icon name="send" /></button>
        </div>
      </div>
    </div>
    {below ? <div className="duya-composer-meta">{below}</div> : null}
  </form>;
}
export function ModelPicker({ id, value, options, onChange, label, placeholder, disabled }: {
  value: string; options: readonly { id: string; name: string; disabled?: boolean }[];
  onChange(value: string): void; id?: string; label?: string; placeholder?: string; disabled?: boolean;
}) {
  return <Select id={id} aria-label={label} value={value} onChange={event => onChange(event.target.value)} disabled={disabled}>
    {placeholder && <option value="" disabled>{placeholder}</option>}
    {options.map(option => <option key={option.id} value={option.id} disabled={option.disabled}>{option.name}</option>)}
  </Select>;
}

export function PlainTextMessage({ text }: { text: string }) {
  return <pre data-duya-markdown="plaintext-fallback" className="duya-plain-text">{text}</pre>;
}
