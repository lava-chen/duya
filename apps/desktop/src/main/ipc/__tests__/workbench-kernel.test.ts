import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import type { KernelClient } from '@duya/client-sdk';
import { createWorkbenchKernelBridge } from '../workbench-kernel';

class FakeSender extends EventEmitter {
  constructor(readonly id: number) { super(); }
  isDestroyed() { return false; }
  send = vi.fn();
}

it('limits IPC operations to the owning renderer and releases watches', async () => {
  const unwatch = vi.fn(async () => {});
  let onEvent: ((data: unknown) => void) | undefined;
  const client = {
    call: vi.fn(async () => ({ actors: [] })), close: vi.fn(),
    journal: { watch: vi.fn(async (_request: unknown, callbacks: { onEvent: (data: unknown) => void }) => { onEvent = callbacks.onEvent; return { unwatch }; }) },
  };
  const bridge = createWorkbenchKernelBridge('/tmp/kernel.sock', vi.fn(async () => client as unknown as KernelClient));
  const owner = new FakeSender(1); const other = new FakeSender(2);
  const id = await bridge.connect(owner);
  expect(await bridge.call(owner, id, 'actors.list', {})).toEqual({ actors: [] });
  await expect(bridge.call(other, id, 'actors.list', {})).rejects.toThrow('unavailable');
  await expect(bridge.call(owner, id, 'secrets.set', {})).rejects.toThrow('Unsupported');
  await expect(bridge.call(owner, id, 'actors.signal', { signal: 'KILL' })).rejects.toThrow('Unsupported');
  await bridge.watch(owner, id, 'watch-1', { actor_id: 'actor', from_seq: 0, include_ephemeral: true, include_children: false });
  onEvent?.({ event_type: 'ACTOR_PARKED' });
  expect(owner.send).toHaveBeenCalledWith('workbench-kernel:event', { id, key: 'watch-1', type: 'event', data: { event_type: 'ACTOR_PARKED' } });
  await bridge.unwatch(owner, id, 'watch-1'); expect(unwatch).toHaveBeenCalledOnce();
  bridge.close(owner, id); expect(client.close).toHaveBeenCalledOnce();
});

it('closes the Kernel connection when its renderer is destroyed', async () => {
  const client = { close: vi.fn() };
  const bridge = createWorkbenchKernelBridge('/tmp/kernel.sock', vi.fn(async () => client as unknown as KernelClient));
  const sender = new FakeSender(3);
  const id = await bridge.connect(sender);
  sender.emit('destroyed');
  expect(client.close).toHaveBeenCalledOnce();
  await expect(bridge.call(sender, id, 'actors.list', {})).rejects.toThrow('unavailable');
});
