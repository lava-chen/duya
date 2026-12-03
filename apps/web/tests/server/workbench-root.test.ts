/** @vitest-environment jsdom */
import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ connect: vi.fn(), refresh: vi.fn(), focus: vi.fn(), dispose: vi.fn(), close: vi.fn() }));
vi.mock('@duya/client-sdk/ws', () => ({ connectWsClient: mocks.connect }));
vi.mock('@duya/client', () => ({
  DuyaSessionClient: class {},
  UiSessionHub: class { refreshSummaries = mocks.refresh; openOrFocus = mocks.focus; dispose = mocks.dispose; },
}));
vi.mock('@duya/ui/extensions', () => ({ createBuiltinUiExtensions: () => [] }));
vi.mock('@duya/ui/runtime', () => ({
  fetchActivationPayload: vi.fn(),
  UiWorkbenchLoader: ({ hub }: { hub?: unknown }) => React.createElement('div', null, hub ? 'connected shell' : 'disconnected shell'),
}));
import { WebWorkbenchRoot } from '../../src/client/workbench-root.js';

afterEach(() => { cleanup(); vi.clearAllMocks(); });
it('connects the shell to an existing session and closes the connection on unmount', async () => {
  mocks.connect.mockResolvedValue({ close: mocks.close });
  mocks.refresh.mockResolvedValue([{ actorId: 'actor-1' }]);
  mocks.focus.mockResolvedValue({});
  mocks.dispose.mockResolvedValue(undefined);
  const view = render(React.createElement(WebWorkbenchRoot));
  const shell = await screen.findByText('connected shell');
  expect(shell.closest('[data-duya-workbench]')?.getAttribute('data-duya-product')).toBe('web');
  expect(mocks.focus).toHaveBeenCalledWith('actor-1');
  expect(mocks.connect.mock.calls[0]?.[0]).toMatch(/\/api\/workbench\/kernel$/);
  view.unmount();
  await waitFor(() => expect(mocks.close).toHaveBeenCalledOnce());
});

it('releases a connection if the view closes while a session is opening', async () => {
  const { act } = await import('@testing-library/react');
  let finish: () => void = () => {};
  mocks.connect.mockResolvedValue({ close: mocks.close });
  mocks.refresh.mockResolvedValue([{ actorId: 'actor-1' }]);
  mocks.focus.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
  mocks.dispose.mockResolvedValue(undefined);
  const view = render(React.createElement(WebWorkbenchRoot));
  await waitFor(() => expect(mocks.focus).toHaveBeenCalledOnce());
  view.unmount();
  expect(mocks.close).not.toHaveBeenCalled();
  await act(async () => { finish(); });
  await waitFor(() => expect(mocks.close).toHaveBeenCalledOnce());
  expect(mocks.dispose).toHaveBeenCalledOnce();
});
