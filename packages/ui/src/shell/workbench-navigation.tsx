import React, { type ReactNode } from "react";
import { Icon, IconButton, Menu, MenuItem, MenuSeparator, type IconName } from "../primitives";

export interface HarnessOption {
  id: string;
  label: string;
  icon?: IconName;
  iconSrc?: string;
  disabled?: boolean;
}

function HarnessMark({ option }: { option: HarnessOption }) {
  const [failed, setFailed] = React.useState(false);
  return option.iconSrc && !failed
    ? <img className="duya-harness-icon" src={option.iconSrc} alt="" draggable={false} onError={() => setFailed(true)} />
    : option.icon ? <Icon name={option.icon} /> : null;
}

/** Shell-only footer; discovery and configuration remain host concerns. */
export function HarnessSwitcher({ current, options, label, fallback, configureLabel, hub, onSelect, onConfigure }: {
  current?: string | null;
  options: readonly HarnessOption[];
  label: string;
  fallback: string;
  configureLabel: string;
  hub?: { label: string; open(): void };
  onSelect(id: string): void;
  onConfigure(): void;
}) {
  const active = options.find(option => option.id === current);
  return <Menu label={label} placement="top-start" triggerClassName="duya-harness-trigger"
    trigger={<>
      {active && <HarnessMark key={active.iconSrc ?? active.id} option={active} />}
      <span className="duya-menu-label">{active?.label ?? fallback}</span>
      <Icon name="chevronDown" size="sm" /></>}>
    {options.length > 0 && <>
      <div className="duya-harness-list" role="group" aria-label={label}>
        {options.map(item => <MenuItem key={item.id} leading={<HarnessMark key={item.iconSrc ?? item.id} option={item} />} checked={item.id === current}
          disabled={item.disabled} onClick={() => onSelect(item.id)}>{item.label}</MenuItem>)}
      </div>
      <MenuSeparator />
    </>}
    {hub && <MenuItem icon="hub" onClick={hub.open}>{hub.label}</MenuItem>}
    <MenuItem icon="plus" onClick={onConfigure}>{configureLabel}</MenuItem>
  </Menu>;
}

export function WorkbenchTitleBar({ menu, sidebar, back, forward, title, actions }: {
  menu: ReactNode;
  sidebar: { label: string; expanded: boolean; scrolled?: boolean; onClick(): void };
  back: { label: string; onClick?: () => void };
  forward: { label: string; onClick?: () => void };
  title: string;
  actions?: ReactNode;
}) {
  return <header className="duya-window-titlebar">
    <div className="duya-window-controls" data-sidebar-scrolled={sidebar.expanded && sidebar.scrolled ? "true" : undefined}>{menu}
      <IconButton icon="panel" label={sidebar.label} aria-expanded={sidebar.expanded} onClick={sidebar.onClick} />
      <IconButton icon="chevronLeft" label={back.label} disabled={!back.onClick} onClick={back.onClick} />
      <IconButton icon="forward" label={forward.label} disabled={!forward.onClick} onClick={forward.onClick} />
    </div>
    <div className="duya-window-main">
      {title && <span className="duya-window-title" title={title}>{title}</span>}
      {actions}
    </div>
  </header>;
}
