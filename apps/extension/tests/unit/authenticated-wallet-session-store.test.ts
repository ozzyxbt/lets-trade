import { describe, expect, it } from 'vitest';

import { AuthenticatedWalletSessionRecordSchema } from '../../src/bridge/authenticated-wallet-session';
import {
  AUTHENTICATED_WALLET_SESSION_STORAGE_PREFIX,
  AuthenticatedWalletSessionPersistenceError,
  AuthenticatedWalletSessionStore,
  restrictAuthenticatedWalletSessionStorage,
  type AuthenticatedWalletSessionStorageArea,
} from '../../src/bridge/authenticated-wallet-session-store';

const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_SESSION_ID = '22222222-2222-4222-8222-222222222222';

class MemorySessionStorage implements AuthenticatedWalletSessionStorageArea {
  readonly values: Record<string, unknown> = {};
  readonly accessLevels: string[] = [];
  failGet = false;
  failSet = false;
  failRemove = false;
  failRestrict = false;

  async get(keys: string | string[] | null): Promise<Record<string, unknown>> {
    if (this.failGet) throw new Error('storage read unavailable');
    if (keys === null) return { ...this.values };
    const selected: Record<string, unknown> = {};
    for (const key of typeof keys === 'string' ? [keys] : keys) {
      if (Object.prototype.hasOwnProperty.call(this.values, key)) {
        selected[key] = this.values[key];
      }
    }
    return selected;
  }

  async set(items: Record<string, unknown>): Promise<void> {
    if (this.failSet) throw new Error('storage write unavailable');
    Object.assign(this.values, items);
  }

  async remove(keys: string | string[]): Promise<void> {
    if (this.failRemove) throw new Error('storage remove unavailable');
    for (const key of typeof keys === 'string' ? [keys] : keys) delete this.values[key];
  }

  async setAccessLevel(options: { accessLevel: 'TRUSTED_CONTEXTS' }): Promise<void> {
    if (this.failRestrict) throw new Error('storage restriction unavailable');
    this.accessLevels.push(options.accessLevel);
  }
}

function pendingRecord() {
  return AuthenticatedWalletSessionRecordSchema.parse({
    version: 1,
    revision: 0,
    phase: 'pending',
    transcript: {
      protocol: 'desk-wallet-session',
      version: 1,
      action: 'authenticate',
      extensionId: 'a'.repeat(32),
      confirmationId: SESSION_ID,
      expectedAddress: '11111111111111111111111111111111',
      signerOrigin: 'https://signer.desk.example',
      binding: {
        tabId: 7,
        origin: 'https://collectorcrypt.com',
        routeKey: 'https://collectorcrypt.com/assets/solana/example',
        targetMint: '11111111111111111111111111111111',
        chain: 'solana:devnet',
      },
      authenticatedDocument: {
        documentId: 'marketplace-document',
        documentEpoch: 'marketplace-document',
      },
      sidePanelDocumentId: 'side-panel-document',
      issuedAtMs: 1_000,
      expiresAtMs: 31_000,
      sessionExpiresAtMs: 61_000,
      nonceBase64: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
    },
    challengeDigestHex: 'a'.repeat(64),
  });
}

describe('authenticated wallet session store', () => {
  it('uses only its namespace and requires TRUSTED_CONTEXTS access', async () => {
    const storage = new MemorySessionStorage();
    const store = new AuthenticatedWalletSessionStore(storage);
    const record = pendingRecord();
    storage.values.unrelated = { retained: true };

    await restrictAuthenticatedWalletSessionStorage(storage);
    await store.write(SESSION_ID, record);

    expect(storage.accessLevels).toEqual(['TRUSTED_CONTEXTS']);
    expect(storage.values).toEqual({
      unrelated: { retained: true },
      [`${AUTHENTICATED_WALLET_SESSION_STORAGE_PREFIX}${SESSION_ID}`]: record,
    });
    await expect(store.read(SESSION_ID)).resolves.toEqual(record);
    await store.remove(SESSION_ID);
    expect(storage.values).toEqual({ unrelated: { retained: true } });
  });

  it('returns raw malformed records and namespace suffixes for fail-closed cleanup', async () => {
    const storage = new MemorySessionStorage();
    const store = new AuthenticatedWalletSessionStore(storage);
    const hostile = { phase: 'hostile', secretPayload: 'must not enter an error message' };
    storage.values[`${AUTHENTICATED_WALLET_SESSION_STORAGE_PREFIX}${SESSION_ID}`] = hostile;
    storage.values[`${AUTHENTICATED_WALLET_SESSION_STORAGE_PREFIX}not-a-session-id`] = null;
    storage.values[AUTHENTICATED_WALLET_SESSION_STORAGE_PREFIX] = 'empty suffix';
    storage.values.unrelated = 'leave me alone';

    await expect(store.read(SESSION_ID)).resolves.toBe(hostile);
    await expect(store.list()).resolves.toEqual([
      { key: SESSION_ID, value: hostile },
      { key: 'not-a-session-id', value: null },
      { key: '', value: 'empty suffix' },
    ]);

    await store.remove('not-a-session-id');
    await store.remove('');
    expect(storage.values.unrelated).toBe('leave me alone');
    expect(storage.values[`${AUTHENTICATED_WALLET_SESSION_STORAGE_PREFIX}${SESSION_ID}`]).toBe(
      hostile,
    );
  });

  it('strictly rejects writes whose key and transcript confirmation ID differ', async () => {
    const storage = new MemorySessionStorage();
    const store = new AuthenticatedWalletSessionStore(storage);
    const record = pendingRecord();

    await expect(store.write(OTHER_SESSION_ID, record)).rejects.toThrow(/differs/u);
    await expect(store.write(SESSION_ID, { ...record, extra: true } as never)).rejects.toThrow();
    expect(storage.values).toEqual({});
  });

  it('wraps read, list, write, and remove failures without record payloads', async () => {
    const storage = new MemorySessionStorage();
    const store = new AuthenticatedWalletSessionStore(storage);
    const record = pendingRecord();

    storage.failGet = true;
    for (const operation of ['read', 'list'] as const) {
      const failure = operation === 'read' ? store.read(SESSION_ID) : store.list();
      await expect(failure).rejects.toMatchObject({
        name: 'AuthenticatedWalletSessionPersistenceError',
        operation,
      });
      await expect(failure).rejects.not.toThrow(SESSION_ID);
    }
    storage.failGet = false;

    storage.failSet = true;
    const writeFailure = store.write(SESSION_ID, record);
    await expect(writeFailure).rejects.toMatchObject({ operation: 'write' });
    await expect(writeFailure).rejects.not.toThrow(record.transcript.nonceBase64);
    storage.failSet = false;

    storage.failRemove = true;
    const removeFailure = store.remove(SESSION_ID);
    await expect(removeFailure).rejects.toMatchObject({ operation: 'remove' });
    await expect(removeFailure).rejects.not.toThrow(SESSION_ID);
  });

  it('discards hostile storage causes that embed proof material', async () => {
    const sentinel = 'signed-proof-must-not-survive-wrapping';
    const storage: AuthenticatedWalletSessionStorageArea = {
      get: async () => {
        throw Object.assign(new Error(sentinel), { attemptedRecord: { sentinel } });
      },
      set: async () => {
        throw { sentinel };
      },
      remove: async () => {
        throw { sentinel };
      },
      setAccessLevel: async () => {
        throw { sentinel };
      },
    };
    const store = new AuthenticatedWalletSessionStore(storage);

    for (const operation of [
      () => store.read(SESSION_ID),
      () => store.list(),
      () => store.write(SESSION_ID, pendingRecord()),
      () => store.remove(SESSION_ID),
      () => restrictAuthenticatedWalletSessionStorage(storage),
    ]) {
      const error = await operation().catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(AuthenticatedWalletSessionPersistenceError);
      expect(Reflect.has(error as object, 'cause')).toBe(false);
      expect(JSON.stringify(error)).not.toContain(sentinel);
    }
  });

  it('wraps missing or failing Chrome access controls as restrict errors', async () => {
    const missing: AuthenticatedWalletSessionStorageArea = {
      get: async () => ({}),
      set: async () => undefined,
      remove: async () => undefined,
    };
    const storage = new MemorySessionStorage();
    storage.failRestrict = true;

    for (const candidate of [missing, storage]) {
      await expect(restrictAuthenticatedWalletSessionStorage(candidate)).rejects.toMatchObject({
        name: 'AuthenticatedWalletSessionPersistenceError',
        operation: 'restrict',
      });
    }
  });

  it('uses the dedicated persistence error type for Chrome failures', async () => {
    const storage = new MemorySessionStorage();
    const store = new AuthenticatedWalletSessionStore(storage);
    storage.failGet = true;

    await expect(store.read(SESSION_ID)).rejects.toBeInstanceOf(
      AuthenticatedWalletSessionPersistenceError,
    );
  });
});
