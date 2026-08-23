import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { PostgresDeskRepository } from './postgres-repository.js';

const enabled = process.env.DESK_RUN_POSTGRES_TESTS === '1';
const testDatabaseUrl = process.env.TEST_DATABASE_URL;

describe.runIf(enabled && testDatabaseUrl !== undefined)('PostgresDeskRepository (gated)', () => {
  it('connects to an explicitly supplied test database', async () => {
    const repository = new PostgresDeskRepository(testDatabaseUrl!);
    try {
      expect(await repository.checkHealth()).toBe(true);
    } finally {
      await repository.close();
    }
  });

  it('atomically advances opaque same-slot cursor tokens and rejects a stale writer', async () => {
    const repository = new PostgresDeskRepository(testDatabaseUrl!);
    const stream = `test:indexer:${randomUUID()}`;
    const initial = { stream, lastFinalizedSlot: '0', lastSignature: null };
    const first = { stream, lastFinalizedSlot: '43', lastSignature: 'z-opaque-rpc-position' };
    const laterInRpcOrder = {
      stream,
      lastFinalizedSlot: '43',
      lastSignature: 'a-opaque-rpc-position',
    };
    try {
      await repository.applyFinalizedBatch(stream, [], first, initial);
      await expect(
        repository.applyFinalizedBatch(stream, [], laterInRpcOrder, first),
      ).resolves.toEqual([]);
      expect(await repository.getChainCursor(stream)).toEqual(laterInRpcOrder);
      await expect(repository.applyFinalizedBatch(stream, [], first, initial)).rejects.toThrow(
        'cursor changed',
      );
    } finally {
      await repository.close();
    }
  });
});
