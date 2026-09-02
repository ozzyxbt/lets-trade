import {
  AuthenticatedWalletSessionIdSchema,
  AuthenticatedWalletSessionRecordSchema,
  type AuthenticatedWalletSessionRecord,
} from './authenticated-wallet-session';

export const AUTHENTICATED_WALLET_SESSION_STORAGE_PREFIX =
  'desk.authenticated-wallet-session.v1.' as const;

/**
 * The deliberately narrow portion of `chrome.storage.session` needed by the
 * authenticated wallet-session proof state. Keeping the adapter injectable
 * makes worker-restart and persistence-failure behavior testable without
 * granting access to a longer-lived Chrome storage area.
 */
export interface AuthenticatedWalletSessionStorageArea {
  get(keys: string | string[] | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
  setAccessLevel?: (options: { accessLevel: 'TRUSTED_CONTEXTS' }) => Promise<void>;
}

export type AuthenticatedWalletSessionPersistenceOperation =
  | 'read'
  | 'list'
  | 'write'
  | 'remove'
  | 'restrict';

/** Generic persistence failure that never interpolates a session ID or record. */
export class AuthenticatedWalletSessionPersistenceError extends Error {
  readonly operation: AuthenticatedWalletSessionPersistenceOperation;

  constructor(operation: AuthenticatedWalletSessionPersistenceOperation) {
    // Deliberately discard the raw storage error: an implementation may embed
    // attempted record bytes in its message or properties.
    super(`Authenticated wallet session persistence ${operation} failed`);
    this.name = 'AuthenticatedWalletSessionPersistenceError';
    this.operation = operation;
  }
}

function physicalKey(logicalKey: string): string {
  return `${AUTHENTICATED_WALLET_SESSION_STORAGE_PREFIX}${logicalKey}`;
}

function logicalKey(physicalStorageKey: string): string | null {
  return physicalStorageKey.startsWith(AUTHENTICATED_WALLET_SESSION_STORAGE_PREFIX)
    ? physicalStorageKey.slice(AUTHENTICATED_WALLET_SESSION_STORAGE_PREFIX.length)
    : null;
}

function parseStoredRecord(
  sessionId: string,
  rawRecord: AuthenticatedWalletSessionRecord,
): AuthenticatedWalletSessionRecord {
  const record = AuthenticatedWalletSessionRecordSchema.parse(rawRecord);
  if (record.transcript.confirmationId !== sessionId) {
    throw new Error('Authenticated wallet session storage key differs from its confirmation ID');
  }
  return record;
}

/**
 * Restricts session records to extension pages and workers. A Chrome version
 * without this control is unsupported because content scripts must never read
 * wallet-session proof state.
 */
export async function restrictAuthenticatedWalletSessionStorage(
  storageSession: AuthenticatedWalletSessionStorageArea,
): Promise<void> {
  const setAccessLevel = storageSession.setAccessLevel;
  if (typeof setAccessLevel !== 'function') {
    throw new AuthenticatedWalletSessionPersistenceError('restrict');
  }
  try {
    await setAccessLevel.call(storageSession, { accessLevel: 'TRUSTED_CONTEXTS' });
  } catch {
    throw new AuthenticatedWalletSessionPersistenceError('restrict');
  }
}

/**
 * Namespaced, session-only persistence for authenticated wallet proof state.
 *
 * Reads and listings intentionally return raw values so the coordinator can
 * reject and purge malformed hostile state. Writes alone cross the strict
 * record schema and require the physical key to match the transcript's exact
 * confirmation ID.
 */
export class AuthenticatedWalletSessionStore {
  readonly #storageSession: AuthenticatedWalletSessionStorageArea;

  constructor(storageSession: AuthenticatedWalletSessionStorageArea) {
    this.#storageSession = storageSession;
  }

  async read(sessionId: string): Promise<unknown | null> {
    const storageKey = physicalKey(sessionId);
    let values: Record<string, unknown>;
    try {
      values = await this.#storageSession.get(storageKey);
    } catch {
      throw new AuthenticatedWalletSessionPersistenceError('read');
    }
    if (!Object.prototype.hasOwnProperty.call(values, storageKey)) return null;
    return values[storageKey];
  }

  async write(sessionId: string, rawRecord: AuthenticatedWalletSessionRecord): Promise<void> {
    const key = AuthenticatedWalletSessionIdSchema.parse(sessionId);
    const record = parseStoredRecord(key, rawRecord);
    try {
      await this.#storageSession.set({ [physicalKey(key)]: record });
    } catch {
      throw new AuthenticatedWalletSessionPersistenceError('write');
    }
  }

  async remove(sessionId: string): Promise<void> {
    // Cleanup may intentionally pass an invalid logical suffix returned by
    // list(), so removal must not parse it as a session ID first.
    try {
      await this.#storageSession.remove(physicalKey(sessionId));
    } catch {
      throw new AuthenticatedWalletSessionPersistenceError('remove');
    }
  }

  async list(): Promise<readonly { key: string; value: unknown }[]> {
    let values: Record<string, unknown>;
    try {
      values = await this.#storageSession.get(null);
    } catch {
      throw new AuthenticatedWalletSessionPersistenceError('list');
    }
    const entries: { key: string; value: unknown }[] = [];
    for (const [storageKey, value] of Object.entries(values)) {
      const key = logicalKey(storageKey);
      if (key !== null) entries.push({ key, value });
    }
    return entries;
  }
}
