import { describe, expect, it } from 'vitest';
import { handleMemoryTierRpc } from '../tier-rpc';

describe('handleMemoryTierRpc session-to-actor binding', () => {
  it('rejects a bot session writing memory as another agent', async () => {
    const result = await handleMemoryTierRpc({
      action: 'write',
      sessionId: 'bot:alice',
      payload: {
        action: 'write',
        actorAgentId: 'bob',
        tier: 'agent',
        dedupeKey: 'pref-1',
        fact: 'Prefers concise replies',
      },
    });

    expect(result).toEqual({
      success: false,
      error: {
        code: 'IDENTITY_MISMATCH',
        message: 'The calling identity does not match this session — you may only write memory as yourself.',
      },
    });
  });
});
