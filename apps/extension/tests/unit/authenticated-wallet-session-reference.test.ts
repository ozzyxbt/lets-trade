import { describe, expect, it } from 'vitest';

import type { AuthenticatedDocumentBinding } from '../../src/bridge/authenticated-document';
import {
  authenticatedWalletSessionReferenceFromSnapshot,
  authenticatedWalletSessionSnapshotFromReference,
  AuthenticatedWalletSessionReferenceError,
} from '../../src/bridge/authenticated-wallet-session-reference';
import type { AuthenticatedWalletSessionPrelaunchSnapshot } from '../../src/bridge/authenticated-wallet-session';
import type { WalletContextBinding } from '../../src/bridge/wallet-session';

const NOW_MS = 1_700_000_000_000;
const SESSION_EXPIRES_AT_MS = NOW_MS + 15 * 60_000;
const ADDRESS = '49DHPHUUkpUkUcsF7CgTTnfJjabQgGzPzZke54vXC197';

const binding: WalletContextBinding = {
  tabId: 7,
  origin: 'https://collectorcrypt.com',
  routeKey: `https://collectorcrypt.com/assets/solana/${ADDRESS}`,
  targetMint: ADDRESS,
  chain: 'solana:devnet',
};

const authenticatedDocument: AuthenticatedDocumentBinding = {
  documentId: 'marketplace-document',
  documentEpoch: 'marketplace-document',
};

const session: AuthenticatedWalletSessionPrelaunchSnapshot = {
  confirmationId: '11111111-1111-4111-8111-111111111111',
  revision: 1,
  address: ADDRESS,
  sidePanelDocumentId: 'side-panel-document',
  binding,
  authenticatedDocument,
  prelaunchVerifiedAtMs: NOW_MS,
  sessionExpiresAtMs: SESSION_EXPIRES_AT_MS,
};

function reference() {
  return authenticatedWalletSessionReferenceFromSnapshot({
    session,
    expectedAddress: ADDRESS,
    binding,
    authenticatedDocument,
    nowMs: NOW_MS,
  });
}

describe('authenticated wallet session workflow reference', () => {
  it('persists only the minimum non-secret restart reference', () => {
    expect(reference()).toStrictEqual({
      confirmationId: session.confirmationId,
      revision: 1,
      sidePanelDocumentId: session.sidePanelDocumentId,
      prelaunchVerifiedAtMs: NOW_MS,
      sessionExpiresAtMs: SESSION_EXPIRES_AT_MS,
    });
    expect(JSON.stringify(reference())).not.toContain(ADDRESS);
    expect(JSON.stringify(reference())).not.toContain(binding.routeKey);
    expect(Object.isFrozen(reference())).toBe(true);
  });

  it('reconstructs the exact full snapshot only from outer digest-bound values', () => {
    const reconstructed = authenticatedWalletSessionSnapshotFromReference({
      reference: reference(),
      address: ADDRESS,
      binding,
      authenticatedDocument,
    });

    expect(reconstructed).toStrictEqual(session);
    expect(Object.isFrozen(reconstructed)).toBe(true);
    expect(Object.isFrozen(reconstructed.binding)).toBe(true);
    expect(Object.isFrozen(reconstructed.authenticatedDocument)).toBe(true);
  });

  it.each([
    ['address', { expectedAddress: '11111111111111111111111111111111' }],
    ['tab', { binding: { ...binding, tabId: binding.tabId + 1 } }],
    [
      'origin',
      {
        binding: {
          ...binding,
          origin: 'https://phygitals.com' as const,
          routeKey: `https://phygitals.com/assets/solana/${ADDRESS}`,
        },
      },
    ],
    ['route', { binding: { ...binding, routeKey: `${binding.routeKey}?changed=1` } }],
    ['mint', { binding: { ...binding, targetMint: '11111111111111111111111111111111' } }],
    ['chain', { binding: { ...binding, chain: 'solana:localnet' as const } }],
    [
      'document',
      {
        authenticatedDocument: {
          ...authenticatedDocument,
          documentId: 'other-marketplace-document',
          documentEpoch: 'other-marketplace-document',
        },
      },
    ],
  ])('rejects a snapshot that differs from the outer %s binding', (_label, overrides) => {
    expect(() =>
      authenticatedWalletSessionReferenceFromSnapshot({
        session,
        expectedAddress: ADDRESS,
        binding,
        authenticatedDocument,
        nowMs: NOW_MS,
        ...overrides,
      }),
    ).toThrow(AuthenticatedWalletSessionReferenceError);
  });

  it('rejects inclusive expiry and non-revision-1 snapshots', () => {
    expect(() =>
      authenticatedWalletSessionReferenceFromSnapshot({
        session,
        expectedAddress: ADDRESS,
        binding,
        authenticatedDocument,
        nowMs: SESSION_EXPIRES_AT_MS,
      }),
    ).toThrow(AuthenticatedWalletSessionReferenceError);
    expect(() =>
      authenticatedWalletSessionReferenceFromSnapshot({
        session,
        expectedAddress: ADDRESS,
        binding,
        authenticatedDocument,
        nowMs: NOW_MS - 1,
      }),
    ).toThrow(AuthenticatedWalletSessionReferenceError);
    expect(() =>
      authenticatedWalletSessionReferenceFromSnapshot({
        session: { ...session, revision: 2 },
        expectedAddress: ADDRESS,
        binding,
        authenticatedDocument,
        nowMs: NOW_MS,
      }),
    ).toThrow(AuthenticatedWalletSessionReferenceError);
  });

  it('strictly rejects extra or malformed persisted reference fields', () => {
    expect(() =>
      authenticatedWalletSessionSnapshotFromReference({
        reference: { ...reference(), capability: 'must-not-persist' } as never,
        address: ADDRESS,
        binding,
        authenticatedDocument,
      }),
    ).toThrow(AuthenticatedWalletSessionReferenceError);
    expect(() =>
      authenticatedWalletSessionSnapshotFromReference({
        reference: { ...reference(), sidePanelDocumentId: '' },
        address: ADDRESS,
        binding,
        authenticatedDocument,
      }),
    ).toThrow(AuthenticatedWalletSessionReferenceError);
    for (const invalid of [
      { ...reference(), confirmationId: 'not-a-uuid' },
      { ...reference(), revision: 2 },
      { ...reference(), prelaunchVerifiedAtMs: SESSION_EXPIRES_AT_MS },
      { ...reference(), sessionExpiresAtMs: -1 },
    ]) {
      expect(() =>
        authenticatedWalletSessionSnapshotFromReference({
          reference: invalid as never,
          address: ADDRESS,
          binding,
          authenticatedDocument,
        }),
      ).toThrow(AuthenticatedWalletSessionReferenceError);
    }
  });

  it('does not treat reference reconstruction as a live-expiry authorization check', () => {
    expect(
      authenticatedWalletSessionSnapshotFromReference({
        reference: reference(),
        address: ADDRESS,
        binding,
        authenticatedDocument,
      }).sessionExpiresAtMs,
    ).toBe(SESSION_EXPIRES_AT_MS);
  });
});
