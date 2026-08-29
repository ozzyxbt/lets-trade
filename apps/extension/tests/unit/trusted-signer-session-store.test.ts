import {
  createTrustedSignerRequest,
  TrustedSignerCapabilityRecordSchema,
} from '@desk/wallet-transport';
import { describe, expect, it } from 'vitest';

import {
  restrictTrustedSignerSessionStorage,
  TRUSTED_SIGNER_SESSION_STORAGE_PREFIX,
  TrustedSignerSessionPersistenceError,
  TrustedSignerSessionStore,
  type TrustedSignerSessionStorageArea,
} from '../../src/bridge/trusted-signer-session-store';

const CAPABILITY = 'A'.repeat(43);
const OTHER_CAPABILITY = 'B'.repeat(43);
const EXTENSION_ID = 'a'.repeat(32);

class MemorySessionStorage implements TrustedSignerSessionStorageArea {
  readonly values: Record<string, unknown> = {};
  readonly accessLevels: string[] = [];
  failRead = false;

  async get(keys: string | string[] | null): Promise<Record<string, unknown>> {
    if (this.failRead) throw new Error('storage unavailable');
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
    Object.assign(this.values, items);
  }

  async remove(keys: string | string[]): Promise<void> {
    for (const key of typeof keys === 'string' ? [keys] : keys) delete this.values[key];
  }

  async setAccessLevel(options: { accessLevel: 'TRUSTED_CONTEXTS' }): Promise<void> {
    this.accessLevels.push(options.accessLevel);
  }
}

async function pendingRecord(capability = CAPABILITY) {
  const request = await createTrustedSignerRequest({
    protocol: 'desk-trusted-wallet',
    version: 1,
    operation: 'connect',
    requestId: '11111111-1111-4111-8111-111111111111',
    capability,
    issuedAtMs: 1_000,
    expiresAtMs: 10_000,
    recoveryExpiresAtMs: 10_000,
    expectedAddress: null,
    reviewAction: 'wallet_discovery',
    context: {
      extensionId: EXTENSION_ID,
      signerOrigin: 'https://signer.desk.example',
      signerPath: '/extension-wallet/v1/',
      marketplaceOrigin: 'https://collectorcrypt.com',
      marketplaceRouteKey: 'https://collectorcrypt.com/assets/solana/example',
      marketplaceDocumentId: 'marketplace-document',
      targetMint: '11111111111111111111111111111111',
      chain: 'solana:localnet',
    },
  });
  return TrustedSignerCapabilityRecordSchema.parse({
    version: 1,
    revision: 0,
    phase: 'pending',
    expectedSignerTabId: 7,
    request,
  });
}

describe('trusted signer session store', () => {
  it('uses only its session namespace and requests TRUSTED_CONTEXTS access', async () => {
    const storage = new MemorySessionStorage();
    const store = new TrustedSignerSessionStore(storage);
    const record = await pendingRecord();
    storage.values.unrelated = { retained: true };

    await restrictTrustedSignerSessionStorage(storage);
    await store.write(CAPABILITY, record);

    expect(storage.accessLevels).toEqual(['TRUSTED_CONTEXTS']);
    expect(storage.values).toEqual({
      unrelated: { retained: true },
      [`${TRUSTED_SIGNER_SESSION_STORAGE_PREFIX}${CAPABILITY}`]: record,
    });
    await expect(store.read(CAPABILITY)).resolves.toEqual(record);
    await store.remove(CAPABILITY);
    expect(storage.values).toEqual({ unrelated: { retained: true } });
  });

  it('lists malformed namespace suffixes and values as raw cleanup inputs', async () => {
    const storage = new MemorySessionStorage();
    const store = new TrustedSignerSessionStore(storage);
    const record = await pendingRecord();
    storage.values[`${TRUSTED_SIGNER_SESSION_STORAGE_PREFIX}${CAPABILITY}`] = record;
    storage.values[`${TRUSTED_SIGNER_SESSION_STORAGE_PREFIX}not-a-capability`] = {
      phase: 'hostile',
    };
    storage.values.unrelated = 'leave me alone';

    await expect(store.list()).resolves.toEqual([
      { key: CAPABILITY, value: record },
      { key: 'not-a-capability', value: { phase: 'hostile' } },
    ]);
    await store.remove('not-a-capability');
    expect(storage.values.unrelated).toBe('leave me alone');
  });

  it('strictly rejects writes whose key and record capability differ', async () => {
    const storage = new MemorySessionStorage();
    const store = new TrustedSignerSessionStore(storage);
    const record = await pendingRecord();

    await expect(store.write(OTHER_CAPABILITY, record)).rejects.toThrow(/differs/u);
    await expect(store.write(CAPABILITY, { ...record, extra: true } as never)).rejects.toThrow();
    expect(storage.values).toEqual({});
  });

  it('turns Chrome read failures into a non-payload persistence error', async () => {
    const storage = new MemorySessionStorage();
    const store = new TrustedSignerSessionStore(storage);
    storage.failRead = true;

    await expect(store.read(CAPABILITY)).rejects.toBeInstanceOf(
      TrustedSignerSessionPersistenceError,
    );
    await expect(store.list()).rejects.toBeInstanceOf(TrustedSignerSessionPersistenceError);
  });

  it('fails closed when Chrome session access controls are unavailable', async () => {
    const storage: TrustedSignerSessionStorageArea = {
      get: async () => ({}),
      set: async () => undefined,
      remove: async () => undefined,
    };
    await expect(restrictTrustedSignerSessionStorage(storage)).rejects.toThrow(/access controls/u);
  });
});
