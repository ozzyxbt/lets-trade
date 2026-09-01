import {
  TrustedSignerCapabilityRecordSchema,
  TrustedSignerCapabilitySchema,
  type TrustedSignerCapabilityPersistence,
  type TrustedSignerCapabilityRecord,
} from '@desk/wallet-transport';

export const TRUSTED_SIGNER_SESSION_STORAGE_PREFIX = 'desk.trusted-signer.v1.' as const;

/**
 * The deliberately narrow part of `chrome.storage.session` used by the
 * transport. Keeping it injectable makes the MV3 restart and write-failure
 * behavior testable without granting another storage area to this adapter.
 */
export interface TrustedSignerSessionStorageArea {
  get(keys: string | string[] | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
  setAccessLevel?: (options: { accessLevel: 'TRUSTED_CONTEXTS' }) => Promise<void>;
}

export class TrustedSignerSessionPersistenceError extends Error {
  constructor(operation: 'read' | 'list' | 'write' | 'remove', cause: unknown) {
    super(`Trusted signer session persistence ${operation} failed`, { cause });
    this.name = 'TrustedSignerSessionPersistenceError';
  }
}

function physicalKey(logicalKey: string): string {
  return `${TRUSTED_SIGNER_SESSION_STORAGE_PREFIX}${logicalKey}`;
}

function logicalKey(physicalStorageKey: string): string | null {
  return physicalStorageKey.startsWith(TRUSTED_SIGNER_SESSION_STORAGE_PREFIX)
    ? physicalStorageKey.slice(TRUSTED_SIGNER_SESSION_STORAGE_PREFIX.length)
    : null;
}

function parseStoredRecord(capability: string, raw: unknown): TrustedSignerCapabilityRecord {
  const record = TrustedSignerCapabilityRecordSchema.parse(raw);
  if (record.request.body.capability !== capability) {
    throw new Error('Trusted signer storage key differs from its exact capability');
  }
  return record;
}

/** Restricts session data to extension pages/workers on Chrome versions that expose the API. */
export async function restrictTrustedSignerSessionStorage(
  storageSession: TrustedSignerSessionStorageArea,
): Promise<void> {
  const setAccessLevel = storageSession.setAccessLevel;
  if (typeof setAccessLevel !== 'function') {
    throw new Error('Trusted signer requires Chrome session storage access controls');
  }
  await setAccessLevel.call(storageSession, { accessLevel: 'TRUSTED_CONTEXTS' });
}

/**
 * Namespaced, session-only persistence for trusted-signer capabilities.
 *
 * `write` parses the complete strict package schema. Raw reads and listings
 * (including malformed namespace suffixes) go only to the coordinator, which
 * strictly parses them before use and can remove hostile records at startup.
 */
export class TrustedSignerSessionStore implements TrustedSignerCapabilityPersistence {
  readonly #storageSession: TrustedSignerSessionStorageArea;

  constructor(storageSession: TrustedSignerSessionStorageArea) {
    this.#storageSession = storageSession;
  }

  async read(capability: string): Promise<unknown | null> {
    const storageKey = physicalKey(capability);
    let values: Record<string, unknown>;
    try {
      values = await this.#storageSession.get(storageKey);
    } catch (error) {
      throw new TrustedSignerSessionPersistenceError('read', error);
    }
    if (!Object.prototype.hasOwnProperty.call(values, storageKey)) return null;
    // Validation belongs to the coordinator immediately above this raw
    // persistence boundary. Keeping this raw is necessary for startup cleanup
    // to inspect and remove invalid keys and malformed records fail-closed.
    return values[storageKey];
  }

  async write(capability: string, rawRecord: TrustedSignerCapabilityRecord): Promise<void> {
    const key = TrustedSignerCapabilitySchema.parse(capability);
    const record = parseStoredRecord(key, rawRecord);
    try {
      await this.#storageSession.set({ [physicalKey(key)]: record });
    } catch (error) {
      throw new TrustedSignerSessionPersistenceError('write', error);
    }
  }

  async remove(capability: string): Promise<void> {
    // The coordinator may pass an invalid logical suffix discovered by list()
    // specifically so malformed namespaced storage can still be purged.
    try {
      await this.#storageSession.remove(physicalKey(capability));
    } catch (error) {
      throw new TrustedSignerSessionPersistenceError('remove', error);
    }
  }

  async list(): Promise<readonly { key: string; value: unknown }[]> {
    let values: Record<string, unknown>;
    try {
      values = await this.#storageSession.get(null);
    } catch (error) {
      throw new TrustedSignerSessionPersistenceError('list', error);
    }
    const entries: { key: string; value: unknown }[] = [];
    for (const [storageKey, value] of Object.entries(values)) {
      const key = logicalKey(storageKey);
      if (key !== null) entries.push({ key, value });
    }
    return entries;
  }
}
