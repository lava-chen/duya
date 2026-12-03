import { expect, it, vi } from 'vitest';
import { connectDesktopWorkbenchKernel } from '../../../renderer/workbench-kernel';
import type { WorkbenchKernelAPI } from '../../../contracts/workbench-kernel';

it('projects an IPC-backed Kernel session and routes messages and watch events', async () => {
  const actor = { actor_id: 'actor', metadata: { protocol: 'test', traits: ['duya.conversation/v1'] }, mounts: [{ virtual_path: '/workspace', host_path: '/repo' }], status: 'ACTIVE', latest_cp_seq: 0, parent_actor_id: null, fork_source: null, created_at_ms: 1, updated_at_ms: 1 };
  let listener: (event: unknown) => void = () => {};
  let watchKey = '';
  const api: WorkbenchKernelAPI = {
    connect: vi.fn(async () => 'connection'),
    call: vi.fn(async (_id, op) => {
      if (op === 'actors.list') return { actors: [actor] };
      if (op === 'actors.get') return { actor };
      if (op === 'actors.entries') return { entries: [], cp_seq: 0, head_entry_id: null, actor_last_entry_seq: 0 };
      if (op === 'traps.list') return { traps: [] };
      if (op === 'channels.send') return { seq: 1, actor_woken: true };
      throw new Error(`unexpected ${op}`);
    }),
    watch: vi.fn(async (_id, key) => { watchKey = key; }),
    unwatch: vi.fn(async () => {}), close: vi.fn(async () => {}),
    onEvent: (callback) => { listener = callback; return () => {}; },
  };
  const connection = await connectDesktopWorkbenchKernel(api);
  expect((await connection.client.listSessionSummaries())[0]?.workspace).toBe('/repo');
  const session = await connection.client.openSession('actor');
  listener({ id: 'connection', key: watchKey, type: 'event', data: { seq: 1, actor_id: 'actor', event_type: 'ACTOR_PARKED', payload: null } });
  expect(session.store.getSnapshot().status).toBe('PARKED');
  await session.send({ kind: 'user_msg', content: [{ type: 'text', text: 'hello' }] });
  expect(api.call).toHaveBeenCalledWith('connection', 'channels.send', expect.objectContaining({ actor_id: 'actor' }));
  await session.close(); expect(api.unwatch).toHaveBeenCalledWith('connection', watchKey);
  connection.close(); expect(api.close).toHaveBeenCalledWith('connection');
});
