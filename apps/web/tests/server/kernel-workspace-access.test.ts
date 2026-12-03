import { expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ list: vi.fn(), close: vi.fn(), connect: vi.fn() }));
vi.mock('@duya/client-sdk', () => ({ connectClient: mocks.connect }));
import { createKernelWorkspaceAccess } from '../../src/server/kernel-workspace-access.js';

it('obtains current workspace mounts from the kernel and closes its connection', async () => {
  mocks.connect.mockResolvedValue({ actors: { list: mocks.list }, close: mocks.close });
  mocks.list.mockResolvedValue({ actors: [{ mounts: [{ virtual_path: '/other', host_path: '/other' }, { virtual_path: '/workspace', host_path: '/repo' }] }, { mounts: [{ virtual_path: '/project', host_path: '/fallback' }] }, { mounts: [] }] });
  const access = createKernelWorkspaceAccess('/tmp/kernel.sock');
  expect(await access.roots()).toEqual(['/repo', '/fallback']);
  expect(mocks.connect).toHaveBeenCalledWith('/tmp/kernel.sock');
  expect(mocks.close).toHaveBeenCalledOnce();
  mocks.list.mockRejectedValueOnce(new Error('disconnected'));
  await expect(access.roots()).rejects.toThrow('disconnected');
  expect(mocks.close).toHaveBeenCalledTimes(2);
});
