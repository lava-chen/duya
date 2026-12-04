import React, { type ReactNode } from "react";
import { Icon, type IconName } from "./icon";

type Actions = readonly [ReactNode?, ReactNode?, ReactNode?];

export function ActionCell({ children }: { children?: ReactNode }) {
  return <span className="duya-action-cell" data-duya-role="action-cell">{children}</span>;
}

function TrailingSlots({ actions }: { actions?: Actions }) {
  return <span className="duya-trailing-slots">
    <ActionCell>{actions?.[0]}</ActionCell>
    <ActionCell>{actions?.[1]}</ActionCell>
    <ActionCell>{actions?.[2]}</ActionCell>
  </span>;
}

type ListLineProps = { children: ReactNode; actions?: Actions };

export function ListSectionHeader({ children, actions }: ListLineProps) {
  return <div className="duya-list-line duya-list-heading" data-duya-role="section-header">
    <span className="duya-list-label">{children}</span>
    <TrailingSlots actions={actions} />
  </div>;
}

export function ListRow({ children, actions, selected = false }: ListLineProps & { selected?: boolean }) {
  return <div className="duya-list-line duya-list-row" data-duya-role="list-row" data-selected={selected || undefined}>
    <span className="duya-list-label">{children}</span>
    <TrailingSlots actions={actions} />
  </div>;
}

/** Label with a leading icon, shared by every navigation row so glyph size and gap stay uniform. */
export function ListItemLabel({ icon, children }: { icon?: IconName; children: ReactNode }) {
  return <span className="duya-list-item-label">
    {icon && <Icon name={icon} />}
    <span className="duya-list-item-text">{children}</span>
  </span>;
}
