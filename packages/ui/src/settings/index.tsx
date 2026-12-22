import React, { useId, useState, type ReactNode } from "react";
import { Button } from "../primitives/button";
import { Dialog } from "../primitives/dialog";
import { Input } from "../primitives/input";
import { Select } from "../primitives/select";
import { Switch } from "../primitives/switch";

import { Icon } from "../primitives/icon";

export function SettingsDialog({ density, className, ...props }: React.ComponentProps<typeof Dialog> & {
  density?: "compact";
}) {
  const classes = [density === "compact" ? "duya-settings-dialog--compact" : undefined, className].filter(Boolean).join(" ");
  return <Dialog {...props} className={classes || undefined} />;
}

export function SettingsLayout({ title, children }: { title: string; children: ReactNode }) {
  return <div className="duya-settings-page" data-duya-slot="settings">
    <h1>{title}</h1>
    {children}
  </div>;
}
export function SettingsSection({ title, children }: { title: string; children: ReactNode }) {
  const heading = useId();
  return <section className="duya-settings-section" aria-labelledby={heading}>
    <h2 id={heading}>{title}</h2>
    {children}
  </section>;
}
export function SettingsGroup({ children }: { children: ReactNode }) {
  return <div className="duya-settings-group">{children}</div>;
}
const directControls = new Set<React.ReactElement["type"]>([Input, Select, Switch, Button, "input", "select", "textarea", "button"]);

export function SettingsRow({ title, description, control }: { title: ReactNode; description?: ReactNode; control?: ReactNode }) {
  const descriptionId = useId();
  // Only direct form controls are known to forward ARIA props. Composite controls own their semantics.
  if (description && React.isValidElement<React.AriaAttributes>(control)
    && directControls.has(control.type)) {
    control = React.cloneElement(control, {
      "aria-describedby": [control.props["aria-describedby"], descriptionId].filter(Boolean).join(" "),
    });
  }
  return <div className="duya-settings-row">
    <div className="duya-settings-copy">
      <div>{title}</div>
      {description && <div className="duya-settings-description" id={descriptionId}>{description}</div>}
    </div>
    {control && <div className="duya-settings-control">{control}</div>}
  </div>;
}
type Item<T extends string> = { id: T; label: string; icon?: ReactNode };
export function SettingsNavigation<T extends string>({
  items, active, onSelect, label, backLabel, onBack, searchLabel, emptyLabel,
}: {
  items: readonly Item<T>[];
  active: T;
  onSelect(id: T): void;
  label: string;
  backLabel: string;
  onBack(): void;
  searchLabel: string;
  emptyLabel: string;
}) {
  const [query, setQuery] = useState("");
  const visibleItems = items.filter(item => item.label.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));

  return <div className="duya-settings-nav">
    <Button className="duya-settings-nav-button duya-settings-back" onClick={onBack}>
      <Icon name="back" />{backLabel}
    </Button>
    <label className="duya-settings-search">
      <Icon name="search" />
      <Input type="search" aria-label={searchLabel} placeholder={searchLabel} value={query}
        onChange={event => setQuery(event.currentTarget.value)} />
    </label>
    <nav aria-label={label}>
      {visibleItems.map(item => <Button className="duya-settings-nav-button" key={item.id}
        aria-current={active === item.id ? "page" : undefined} onClick={() => onSelect(item.id)}>{item.icon}{item.label}</Button>)}
      {!visibleItems.length && <p className="duya-settings-empty" role="status">{emptyLabel}</p>}
    </nav>
  </div>;
}
