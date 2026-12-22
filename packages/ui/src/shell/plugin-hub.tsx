import React, { useId, useState, type ReactNode } from "react";
import { Button, Icon, Input, ListRow, ListSectionHeader, type IconName } from "../primitives";

export function PluginHubList({ title, toolbar, filters, children, empty, controlsHidden }: {
  title: string; toolbar?: ReactNode; filters?: ReactNode; children: ReactNode; empty?: ReactNode; controlsHidden?: boolean;
}) {
  const id = useId();
  return <section data-duya-slot="hub" aria-labelledby={id}>
    <h1 id={id}>{title}</h1>
    {toolbar && <div className="duya-hub-toolbar" hidden={controlsHidden}>{toolbar}</div>}
    {filters && <div className="duya-hub-filters" hidden={controlsHidden}>{filters}</div>}
    <div className="duya-hub-content">{children}{empty}</div>
  </section>;
}

export function PluginHubSearch({ label, value, onChange, dialogFocus }: {
  label: string; value: string; onChange(value: string): void; dialogFocus?: boolean;
}) {
  return <div className="duya-hub-search">
    <Icon name="search" />
    <Input type="search" autoFocus={dialogFocus} data-duya-dialog-focus={dialogFocus ? "" : undefined} aria-label={label} placeholder={label} value={value} onChange={event => onChange(event.target.value)} />
  </div>;
}

export function PluginHubGroup({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  const id = useId();
  return <section className="duya-hub-group" aria-labelledby={id}>
    <ListSectionHeader><h2 id={id}>{title} <span>{count}</span></h2></ListSectionHeader>
    <div className="duya-hub-list">{children}</div>
  </section>;
}

export function PluginHubItem({ title, description, status, image, mark, icon = "plugin", onDetails, label, actions }: {
  title: string; description?: string; status?: string; image?: string; mark?: ReactNode; icon?: IconName; label: string;
  onDetails(): void; actions?: readonly [ReactNode?, ReactNode?, ReactNode?];
}) {
  const [failedImage, setFailedImage] = useState<string>();
  return <ListRow actions={actions}>
    <Button className="duya-hub-entry" aria-label={label} onClick={onDetails}>
      {mark ?? <span className="duya-hub-mark">
        {image && image !== failedImage ? <img src={image} draggable={false} alt="" onError={() => setFailedImage(image)} /> : <Icon name={icon} />}
      </span>}
      <span className="duya-hub-copy">
        <span className="duya-hub-name"><strong>{title}</strong>{status && <small className="duya-hub-state">{status}</small>}</span>
        {description && <small className="duya-hub-description">{description}</small>}
      </span>
    </Button>
  </ListRow>;
}

export function PluginHubEmpty({ title, description, children }: { title: string; description: string; children?: ReactNode }) {
  return <div className="duya-hub-empty-panel">
    <h2>{title}</h2>
    <p>{description}</p>
    {children && <div className="duya-hub-empty-actions">{children}</div>}
  </div>;
}
