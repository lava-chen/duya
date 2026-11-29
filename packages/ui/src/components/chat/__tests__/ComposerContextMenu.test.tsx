// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { describe, expect, it, vi } from 'vitest';
import { ComposerContextMenu } from '../ComposerContextMenu';

const registry = vi.hoisted(() => ({
  list: vi.fn(), enable: vi.fn(), disable: vi.fn(),
}));
vi.mock('@/lib/plugin-ipc', () => ({ getPluginAPI: () => ({ registry }) }));

describe('ComposerContextMenu', () => {
  it('separates standalone MCP from plugin servers and connects independent switches', async () => {
    registry.list.mockResolvedValue({ success: true, data: [{ id: 'docs', name: 'Docs', enabled: false }] });
    registry.enable.mockResolvedValue({ success: true });
    const changed = vi.fn().mockResolvedValue(undefined);
    const onServer = vi.fn();
    const onToggleServer = vi.fn().mockResolvedValue(undefined);
    render(<ComposerContextMenu items={[]} activeModes={new Set()} servers={[
      { name: 'local', source: 'settings', writable: true, enabled: true },
      { name: 'plugin-internal', source: 'plugin', writable: false, enabled: true },
    ]} onMode={vi.fn()} onFiles={vi.fn()} onPlugin={vi.fn()} onServer={onServer}
      onPluginsChanged={changed} onToggleServer={onToggleServer} onManage={vi.fn()} onClose={vi.fn()} />);
    fireEvent.click(screen.getByText('Plugin & MCP'));
    expect(await screen.findByText('Docs')).toBeInTheDocument();
    expect(screen.getByText('local')).toBeInTheDocument();
    expect(screen.queryByText('plugin-internal')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('switch', { name: 'Docs enabled' }));
    await waitFor(() => expect(registry.enable).toHaveBeenCalledWith('docs'));
    await waitFor(() => expect(changed).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('switch', { name: 'local enabled' }));
    await waitFor(() => expect(onToggleServer).toHaveBeenCalledWith('local', false));
    expect(onServer).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Search Plugin and MCP' }), { target: { value: 'local' } });
    expect(screen.queryByText('Docs')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('local'));
    expect(onServer).toHaveBeenCalledWith('local');
  });
});
