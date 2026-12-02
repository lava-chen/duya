import { useEffect, useRef, useState } from 'react';
import { ArrowLeftIcon, CaretRightIcon, PlugIcon, PaperclipIcon } from '@/components/icons';
import { getPluginAPI } from '@/lib/plugin-ipc';
import type { PluginRegistryEntry } from '@/lib/plugin-types';
import type { PopoverItem } from '@/types/slash-command';
import type { ModeModifierId } from '@/types/mode-id';
import { isModeExcludedByActive } from '@/types/mode-id';

interface ComposerContextMenuProps {
  items: PopoverItem[];
  activeModes: Set<ModeModifierId>;
  servers: Array<{ name: string; enabled?: boolean; writable?: boolean; source?: 'settings' | 'plugin' | 'bundled'; connectionStatus?: string }>;
  placement?: 'top' | 'bottom';
  onPluginsChanged: () => Promise<void>;
  onMode: (mode: ModeModifierId) => void;
  onFiles: () => void;
  onPlugin: (id: string) => void;
  onServer: (name: string) => void;
  onToggleServer: (name: string, enabled: boolean) => Promise<void>;
  onManage: () => void;
  onClose: () => void;
}

function PluginIcon({ icon }: { icon?: string }) {
  const [failed, setFailed] = useState(false);
  if (!icon || failed) return <PlugIcon size={14} />;
  return <img src={icon} alt="" className="h-3.5 w-3.5 shrink-0 rounded-sm object-contain" onError={() => setFailed(true)} />;
}

/** The plus menu is independent of the typed @ completion menu. */
export function ComposerContextMenu({ items, activeModes, servers, placement = 'top', onPluginsChanged, onMode, onFiles, onPlugin, onServer, onToggleServer, onManage, onClose }: ComposerContextMenuProps) {
  const [view, setView] = useState<'root' | 'integrations'>('root');
  const [query, setQuery] = useState('');
  const [plugins, setPlugins] = useState<PluginRegistryEntry[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const refresh = async () => {
    const api = getPluginAPI();
    if (!api) return;
    try {
      const result = await api.registry.list();
      if (!result.success) throw new Error(result.error || 'Failed to load plugins');
      setPlugins((result.data ?? []).sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id)));
    } catch (e) { setError(e instanceof Error ? e.message : 'Failed to load plugins'); }
  };
  useEffect(() => { void refresh(); search.current?.focus(); }, []);
  useEffect(() => {
    const close = (event: MouseEvent) => {
      if (!root.current?.contains(event.target as Node) && !(event.target as Element).closest('[data-plus-trigger]')) onClose();
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [onClose]);
  const filter = query.trim().toLowerCase();
  const modes = items.filter(item => item.kind === 'mode' && `${item.label} ${item.description ?? ''}`.toLowerCase().includes(filter));
  const shownPlugins = plugins.filter(plugin => `${plugin.name} ${plugin.id}`.toLowerCase().includes(filter));
  // Only settings-owned servers are standalone; plugin servers belong to their plugin.
  const shownServers = servers.filter(server => server.source === 'settings' && server.name.toLowerCase().includes(filter));
  const togglePlugin = async (plugin: PluginRegistryEntry) => {
    const api = getPluginAPI();
    if (!api || busy) return;
    setBusy(plugin.id); setError('');
    try {
      const result = plugin.enabled ? await api.registry.disable(plugin.id) : await api.registry.enable(plugin.id);
      if (!result.success) throw new Error(result.error || 'Failed to update plugin');
      await refresh();
      await onPluginsChanged();
    } catch (e) { setError(e instanceof Error ? e.message : 'Failed to update plugin'); }
    finally { setBusy(null); }
  };
  const highlight = (text: string) => {
    const at = filter ? text.toLowerCase().indexOf(filter) : -1;
    return at < 0 ? text : <>{text.slice(0, at)}<mark className="bg-transparent text-[var(--accent)]">{text.slice(at, at + filter.length)}</mark>{text.slice(at + filter.length)}</>;
  };
  const row = 'flex min-h-7 w-full items-center gap-2 rounded-md px-2 text-left text-xs hover:bg-[var(--surface-hover)] focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--accent)]';
  const toggle = (checked: boolean, disabled: boolean, label: string, action: () => void) => (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled} onClick={action}
      className="relative mr-2 h-4 w-7 shrink-0 rounded-full disabled:opacity-40"
      style={{ background: checked ? 'var(--accent)' : 'var(--muted)' }}>
      <span className="absolute top-0.5 h-3 w-3 rounded-full bg-white" style={{ left: checked ? 14 : 2 }} />
    </button>
  );
  return <div ref={root} className={`absolute left-0 z-50 w-full overflow-hidden rounded-[10px] border shadow-lg ${placement === 'bottom' ? 'top-full mt-2' : 'bottom-full mb-2'}`} style={{ background: 'var(--command-menu-bg)', borderColor: 'var(--command-menu-border)', maxWidth: 920 }} onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); if (view === 'integrations') { setView('root'); setQuery(''); } else onClose(); } else if (e.key === 'Enter' && e.target instanceof HTMLInputElement) { e.preventDefault(); root.current?.querySelector<HTMLButtonElement>('[data-menu-row]:not(:disabled)')?.click(); } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { const buttons = Array.from(root.current?.querySelectorAll<HTMLButtonElement>('[data-menu-row]:not(:disabled)') ?? []); if (!buttons.length) return; e.preventDefault(); const index = buttons.indexOf(document.activeElement as HTMLButtonElement); const next = e.key === 'ArrowDown' ? Math.min(index + 1, buttons.length - 1) : index <= 0 ? buttons.length - 1 : index - 1; buttons[next]?.focus(); } }}>
    <div className="flex items-center gap-1 p-1">
      {view === 'integrations' && <button type="button" className="p-1 text-[var(--muted)]" aria-label="Back" onClick={() => { setView('root'); setQuery(''); }}><ArrowLeftIcon size={15} /></button>}
      <input ref={search} value={query} onChange={e => setQuery(e.target.value)} placeholder={view === 'root' ? '搜索模式、附件…' : '搜索 Plugin 和 MCP…'} aria-label={view === 'root' ? 'Search context' : 'Search Plugin and MCP'} className="min-w-0 flex-1 bg-transparent px-2 py-1 text-xs outline-none" />
      {view === 'integrations' && <button type="button" onClick={onManage} className="px-2 text-xs text-[var(--muted)] hover:text-[var(--text)]">Manage ↗</button>}
    </div>
    <div className="max-h-72 overflow-y-auto p-1 [scrollbar-width:thin]">
      {view === 'root' ? <>
        {modes.map(item => { const mode = item.modeValue as ModeModifierId; const Icon = item.icon; const disabled = !activeModes.has(mode) && isModeExcludedByActive(activeModes, mode); return <button type="button" data-menu-row key={item.value} className={row} disabled={disabled} onClick={() => onMode(mode)}>{Icon && <Icon size={14} />}<span>{highlight(item.label)}</span><span className="truncate text-[var(--muted)]">{highlight(item.description ?? '')}</span>{activeModes.has(mode) && <span className="ml-auto text-[var(--accent)]">✓</span>}</button>; })}
        {(!filter || '添加附件 add files'.includes(filter)) && <button type="button" data-menu-row className={row} onClick={onFiles}><PaperclipIcon size={14} />添加附件</button>}
        {(!filter || 'plugin mcp'.includes(filter)) && <button type="button" data-menu-row className={row} onClick={() => { setView('integrations'); setQuery(''); }}><PlugIcon size={14} />Plugin &amp; MCP<CaretRightIcon size={12} className="ml-auto" /></button>}
        {filter && shownPlugins.filter(plugin => plugin.enabled).map(plugin => <button type="button" data-menu-row key={plugin.id} className={row} onClick={() => onPlugin(plugin.id)}><PluginIcon icon={plugin.icon} /><span>{highlight(plugin.name || plugin.id)}</span><span className="text-[var(--muted)]">Plugin</span></button>)}
        {filter && shownServers.filter(server => server.enabled).map(server => <button type="button" data-menu-row key={server.name} className={row} onClick={() => onServer(server.name)}><PlugIcon size={14} /><span>{highlight(server.name)}</span><span className="text-[var(--muted)]">MCP</span></button>)}
      </> : <>
        {shownPlugins.length > 0 && <div className="px-2 pt-1 text-[11px] text-[var(--muted)]">Plugins</div>}
        {shownPlugins.map(plugin => <div key={plugin.id} className="flex items-center rounded-md hover:bg-[var(--surface-hover)]"><button type="button" data-menu-row className={row + ' min-w-0 flex-1'} disabled={!plugin.enabled} onClick={() => onPlugin(plugin.id)}><PluginIcon icon={plugin.icon} /><span className="truncate">{highlight(plugin.name || plugin.id)}</span></button>{toggle(plugin.enabled, busy === plugin.id, `${plugin.name || plugin.id} enabled`, () => void togglePlugin(plugin))}</div>)}
        {shownServers.length > 0 && <div className="px-2 pt-1 text-[11px] text-[var(--muted)]">本地 MCP</div>}
        {shownServers.map(server => <div key={server.name} className="flex items-center rounded-md hover:bg-[var(--surface-hover)]"><button type="button" data-menu-row className={row + ' min-w-0 flex-1'} disabled={!server.enabled} title="Insert MCP server name into the message" onClick={() => onServer(server.name)}><PlugIcon size={14} /><span className="truncate">{highlight(server.name)}</span><span className="text-[var(--muted)]">{server.connectionStatus}</span></button>{toggle(Boolean(server.enabled), server.writable !== true || busy === `mcp:${server.name}`, `${server.name} enabled`, () => { setBusy(`mcp:${server.name}`); void onToggleServer(server.name, !server.enabled).finally(() => setBusy(null)); })}</div>)}
        {!shownPlugins.length && !shownServers.length && <p className="px-2 py-2 text-xs text-[var(--muted)]">没有匹配的选项</p>}
      </>}
      {error && <p role="alert" className="px-2 py-1 text-xs text-[var(--error)]">{error}</p>}
    </div>
  </div>;
}
