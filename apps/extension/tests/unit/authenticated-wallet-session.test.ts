import { bytesToBase64 } from '@desk/domain';
import { PublicKey } from '@solana/web3.js';
import { beforeAll, describe, expect, it } from 'vitest';

import type { AuthenticatedDocumentBinding } from '../../src/bridge/authenticated-document';
import {
  AuthenticatedWalletSessionCoordinator,
  AuthenticatedWalletSessionRecordSchema,
  type AuthenticatedWalletSessionPersistence,
  type AuthenticatedWalletSessionRecord,
  type ActiveAuthenticatedWalletSessionRecord,
} from '../../src/bridge/authenticated-wallet-session';
import {
  walletConfirmationChallengeFromTranscript,
  type WalletContextBinding,
} from '../../src/bridge/wallet-session';

const EXTENSION_ID = 'a'.repeat(32);
const SIGNER_ORIGIN = 'https://signer.desk.example';
const SESSION_A = '11111111-1111-4111-8111-111111111111';
const SESSION_B = '22222222-2222-4222-8222-222222222222';
const ISSUED_AT_MS = 1_700_000_000_000;
const CHALLENGE_EXPIRES_AT_MS = ISSUED_AT_MS + 60_000;
const SESSION_EXPIRES_AT_MS = ISSUED_AT_MS + 15 * 60_000;

const binding: WalletContextBinding = {
  tabId: 7,
  origin: 'https://collectorcrypt.com',
  routeKey: 'https://collectorcrypt.com/assets/solana/49DHPHUUkpUkUcsF7CgTTnfJjabQgGzPzZke54vXC197',
  targetMint: '49DHPHUUkpUkUcsF7CgTTnfJjabQgGzPzZke54vXC197',
  chain: 'solana:devnet',
};

const authenticatedDocument: AuthenticatedDocumentBinding = {
  documentId: 'marketplace-document',
  documentEpoch: 'marketplace-document',
};

type SigningKey = Readonly<{ address: string; privateKey: CryptoKey }>;
let signer: SigningKey;
let otherSigner: SigningKey;

async function signingKey(): Promise<SigningKey> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { address: new PublicKey(publicKey).toBase58(), privateKey: pair.privateKey };
}

beforeAll(async () => {
  [signer, otherSigner] = await Promise.all([signingKey(), signingKey()]);
});

class MemoryPersistence implements AuthenticatedWalletSessionPersistence {
  readonly values: Map<string, unknown>;
  writes = 0;
  removes = 0;
  failRead = false;
  failList = false;
  failWriteAt: number | null = null;
  failRemove = false;

  constructor(values: Map<string, unknown> = new Map()) {
    this.values = values;
  }

  async read(confirmationId: string): Promise<unknown | null> {
    if (this.failRead) throw new Error('read unavailable');
    return this.values.get(confirmationId) ?? null;
  }

  async write(confirmationId: string, record: AuthenticatedWalletSessionRecord): Promise<void> {
    this.writes += 1;
    if (this.failWriteAt === this.writes) throw new Error('write unavailable');
    this.values.set(confirmationId, record);
  }

  async remove(confirmationId: string): Promise<void> {
    if (this.failRemove) throw new Error('remove unavailable');
    this.removes += 1;
    this.values.delete(confirmationId);
  }

  async list(): Promise<readonly { key: string; value: unknown }[]> {
    if (this.failList) throw new Error('list unavailable');
    return [...this.values].map(([key, value]) => ({ key, value }));
  }
}

function coordinator(
  persistence: MemoryPersistence,
  sessionIds: readonly string[] = [SESSION_A],
): AuthenticatedWalletSessionCoordinator {
  let nextId = 0;
  return new AuthenticatedWalletSessionCoordinator(
    persistence,
    { extensionId: EXTENSION_ID, signerOrigin: SIGNER_ORIGIN },
    {
      createConfirmationId: () => sessionIds[nextId++] ?? SESSION_B,
      createNonceBase64: () => bytesToBase64(new Uint8Array(32).fill(9)),
    },
  );
}

function issueInput(
  expectedAddress = signer.address,
  overrides: Partial<Parameters<AuthenticatedWalletSessionCoordinator['issue']>[0]> = {},
): Parameters<AuthenticatedWalletSessionCoordinator['issue']>[0] {
  return {
    expectedAddress,
    binding,
    authenticatedDocument,
    sidePanelDocumentId: 'side-panel-document',
    issuedAtMs: ISSUED_AT_MS,
    expiresAtMs: CHALLENGE_EXPIRES_AT_MS,
    sessionExpiresAtMs: SESSION_EXPIRES_AT_MS,
    ...overrides,
  };
}

async function proofFor(
  key: SigningKey,
  record: Extract<AuthenticatedWalletSessionRecord, { phase: 'pending' }>,
) {
  const challenge = walletConfirmationChallengeFromTranscript(record.transcript);
  const ownedMessage = new Uint8Array(challenge.message.length);
  ownedMessage.set(challenge.message);
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: 'Ed25519' }, key.privateKey, ownedMessage.buffer),
  );
  return {
    address: key.address,
    signedMessageBase64: challenge.messageBase64,
    signatureBase64: bytesToBase64(signature),
  };
}

async function activeFixture(
  input: {
    persistence?: MemoryPersistence;
    sessionIds?: readonly string[];
  } = {},
): Promise<{
  persistence: MemoryPersistence;
  sessions: AuthenticatedWalletSessionCoordinator;
  active: ActiveAuthenticatedWalletSessionRecord;
}> {
  const persistence = input.persistence ?? new MemoryPersistence();
  const sessions = coordinator(persistence, input.sessionIds);
  const pending = await sessions.issue(issueInput());
  const active = await sessions.activate({
    confirmationId: pending.transcript.confirmationId,
    sidePanelDocumentId: 'side-panel-document',
    result: await proofFor(signer, pending),
    nowMs: ISSUED_AT_MS + 1_000,
  });
  return { persistence, sessions, active };
}

describe('authenticated wallet session coordinator', () => {
  it('persists proof before activation succeeds and re-verifies it after worker recreation', async () => {
    const { persistence, sessions, active } = await activeFixture();

    expect(active).toMatchObject({ phase: 'active', revision: 1 });
    expect(persistence.writes).toBe(2);
    await expect(
      sessions.requireActivePrelaunch({
        expectedAddress: signer.address,
        binding,
        authenticatedDocument,
        sidePanelDocumentId: 'side-panel-document',
        nowMs: ISSUED_AT_MS + 2_000,
      }),
    ).resolves.toMatchObject({
      confirmationId: SESSION_A,
      revision: 1,
      address: signer.address,
      prelaunchVerifiedAtMs: ISSUED_AT_MS + 2_000,
      sessionExpiresAtMs: SESSION_EXPIRES_AT_MS,
    });

    const recreated = coordinator(persistence, [SESSION_B]);
    await expect(
      recreated.requireActivePrelaunch({
        expectedAddress: signer.address,
        binding,
        authenticatedDocument,
        sidePanelDocumentId: 'side-panel-document',
        nowMs: ISSUED_AT_MS + 3_000,
      }),
    ).resolves.toMatchObject({ confirmationId: SESSION_A, address: signer.address });
  });

  it('consumes one proof exactly once under concurrent and sequential replay', async () => {
    const persistence = new MemoryPersistence();
    const sessions = coordinator(persistence);
    const pending = await sessions.issue(issueInput());
    const result = await proofFor(signer, pending);

    const concurrent = await Promise.allSettled([
      sessions.activate({
        confirmationId: SESSION_A,
        sidePanelDocumentId: 'side-panel-document',
        result,
        nowMs: ISSUED_AT_MS + 1_000,
      }),
      sessions.activate({
        confirmationId: SESSION_A,
        sidePanelDocumentId: 'side-panel-document',
        result,
        nowMs: ISSUED_AT_MS + 1_000,
      }),
    ]);
    expect(concurrent.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
    expect(concurrent.filter((item) => item.status === 'rejected')).toHaveLength(1);
    await expect(
      sessions.activate({
        confirmationId: SESSION_A,
        sidePanelDocumentId: 'side-panel-document',
        result,
        nowMs: ISSUED_AT_MS + 2_000,
      }),
    ).rejects.toThrow(/already consumed or revoked/u);
  });

  it('requires the exact initiating side-panel document to consume a proof', async () => {
    const persistence = new MemoryPersistence();
    const sessions = coordinator(persistence);
    const pending = await sessions.issue(issueInput());
    const result = await proofFor(signer, pending);

    await expect(
      sessions.activate({
        confirmationId: SESSION_A,
        sidePanelDocumentId: 'reloaded-side-panel-document',
        result,
        nowMs: ISSUED_AT_MS + 1_000,
      }),
    ).rejects.toThrow(/different side-panel document/u);
    expect(persistence.values.get(SESSION_A)).toMatchObject({ phase: 'pending' });
    await expect(
      sessions.activate({
        confirmationId: SESSION_A,
        sidePanelDocumentId: 'side-panel-document',
        result,
        nowMs: ISSUED_AT_MS + 2_000,
      }),
    ).resolves.toMatchObject({ phase: 'active' });
  });

  it('serializes distinct coordinator wrappers over the same session namespace', async () => {
    const shared = new Map<string, unknown>();
    const firstPersistence = new MemoryPersistence(shared);
    const secondPersistence = new MemoryPersistence(shared);
    const first = coordinator(firstPersistence, [SESSION_A]);
    const second = coordinator(secondPersistence, [SESSION_B]);

    const issued = await Promise.all([first.issue(issueInput()), second.issue(issueInput())]);
    expect(issued.map((record) => record.transcript.confirmationId)).toEqual([
      SESSION_A,
      SESSION_B,
    ]);
    expect(
      [...shared.values()]
        .map((record) => AuthenticatedWalletSessionRecordSchema.parse(record).phase)
        .filter((phase) => phase === 'pending'),
    ).toHaveLength(1);
    expect(shared.get(SESSION_A)).toMatchObject({
      phase: 'superseded',
      supersededByConfirmationId: SESSION_B,
    });

    const pending = AuthenticatedWalletSessionRecordSchema.parse(shared.get(SESSION_B));
    if (pending.phase !== 'pending') throw new Error('Expected the second pending session');
    const result = await proofFor(signer, pending);
    const replay = await Promise.allSettled([
      first.activate({
        confirmationId: SESSION_B,
        sidePanelDocumentId: 'side-panel-document',
        result,
        nowMs: ISSUED_AT_MS + 1_000,
      }),
      second.activate({
        confirmationId: SESSION_B,
        sidePanelDocumentId: 'side-panel-document',
        result,
        nowMs: ISSUED_AT_MS + 1_000,
      }),
    ]);
    expect(replay.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
  });

  it('rejects forged, cross-session, changed-account, and changed-message proofs', async () => {
    const persistence = new MemoryPersistence();
    const sessions = coordinator(persistence, [SESSION_A, SESSION_B]);
    const first = await sessions.issue(issueInput());
    const firstProof = await proofFor(signer, first);
    const second = await sessions.issue(
      issueInput(signer.address, {
        authenticatedDocument: {
          documentId: 'other-marketplace-document',
          documentEpoch: 'other-marketplace-document',
        },
      }),
    );

    for (const result of [
      firstProof,
      { ...firstProof, address: otherSigner.address },
      { ...firstProof, signedMessageBase64: bytesToBase64(new TextEncoder().encode('changed')) },
      { ...firstProof, signatureBase64: bytesToBase64(new Uint8Array(64).fill(7)) },
    ]) {
      await expect(
        sessions.activate({
          confirmationId: second.transcript.confirmationId,
          sidePanelDocumentId: 'side-panel-document',
          result,
          nowMs: ISSUED_AT_MS + 1_000,
        }),
      ).rejects.toThrow();
    }
  });

  it('requires the exact account, tab, origin, route, mint, chain, and Chrome document', async () => {
    const { sessions } = await activeFixture();
    const mismatches: Array<
      Pick<
        Parameters<AuthenticatedWalletSessionCoordinator['requireActivePrelaunch']>[0],
        'expectedAddress' | 'binding' | 'authenticatedDocument' | 'sidePanelDocumentId'
      >
    > = [
      {
        expectedAddress: otherSigner.address,
        binding,
        authenticatedDocument,
        sidePanelDocumentId: 'side-panel-document',
      },
      {
        expectedAddress: signer.address,
        binding: { ...binding, tabId: 8 },
        authenticatedDocument,
        sidePanelDocumentId: 'side-panel-document',
      },
      {
        expectedAddress: signer.address,
        binding: {
          ...binding,
          origin: 'https://phygitals.com',
          routeKey: 'https://phygitals.com/assets/changed',
        },
        authenticatedDocument,
        sidePanelDocumentId: 'side-panel-document',
      },
      {
        expectedAddress: signer.address,
        binding: { ...binding, routeKey: `${binding.routeKey}?changed=1` },
        authenticatedDocument,
        sidePanelDocumentId: 'side-panel-document',
      },
      {
        expectedAddress: signer.address,
        binding: { ...binding, targetMint: otherSigner.address },
        authenticatedDocument,
        sidePanelDocumentId: 'side-panel-document',
      },
      {
        expectedAddress: signer.address,
        binding: { ...binding, chain: 'solana:localnet' },
        authenticatedDocument,
        sidePanelDocumentId: 'side-panel-document',
      },
      {
        expectedAddress: signer.address,
        binding,
        authenticatedDocument: {
          documentId: 'reloaded-document',
          documentEpoch: 'reloaded-document',
        },
        sidePanelDocumentId: 'side-panel-document',
      },
      {
        expectedAddress: signer.address,
        binding,
        authenticatedDocument,
        sidePanelDocumentId: 'reloaded-side-panel-document',
      },
    ];

    for (const mismatch of mismatches) {
      await expect(
        sessions.requireActivePrelaunch({ ...mismatch, nowMs: ISSUED_AT_MS + 2_000 }),
      ).rejects.toThrow();
    }
  });

  it('rejects clock rollback without deleting valid state and expires at exact boundaries', async () => {
    const pendingStorage = new MemoryPersistence();
    const pendingSessions = coordinator(pendingStorage);
    await pendingSessions.issue(issueInput());
    await expect(
      pendingSessions.requireActivePrelaunch({
        expectedAddress: signer.address,
        binding,
        authenticatedDocument,
        sidePanelDocumentId: 'side-panel-document',
        nowMs: ISSUED_AT_MS - 1,
      }),
    ).rejects.toThrow();
    expect(pendingStorage.values.size).toBe(1);

    const { persistence, sessions } = await activeFixture();
    await expect(
      sessions.requireActivePrelaunch({
        expectedAddress: signer.address,
        binding,
        authenticatedDocument,
        sidePanelDocumentId: 'side-panel-document',
        nowMs: ISSUED_AT_MS + 999,
      }),
    ).rejects.toThrow(/activation is in the future/u);
    expect(persistence.values.get(SESSION_A)).toMatchObject({ phase: 'active' });
    await expect(
      sessions.requireActivePrelaunch({
        expectedAddress: signer.address,
        binding,
        authenticatedDocument,
        sidePanelDocumentId: 'side-panel-document',
        nowMs: SESSION_EXPIRES_AT_MS - 1,
      }),
    ).resolves.toBeDefined();
    await expect(
      sessions.requireActivePrelaunch({
        expectedAddress: signer.address,
        binding,
        authenticatedDocument,
        sidePanelDocumentId: 'side-panel-document',
        nowMs: SESSION_EXPIRES_AT_MS,
      }),
    ).rejects.toThrow(/No unique authenticated/u);
    expect(persistence.values.size).toBe(0);

    const revokeStorage = new MemoryPersistence();
    const revokeSessions = coordinator(revokeStorage);
    await revokeSessions.issue(issueInput());
    await expect(
      revokeSessions.revoke({
        confirmationId: SESSION_A,
        reason: 'USER_REVOKED',
        nowMs: CHALLENGE_EXPIRES_AT_MS,
      }),
    ).rejects.toThrow(/expired before revocation/u);
    expect(revokeStorage.values.size).toBe(0);
  });

  it('supersedes the only live session before exposing a new challenge', async () => {
    const persistence = new MemoryPersistence();
    const sessions = coordinator(persistence, [SESSION_A, SESSION_B]);
    const first = await sessions.issue(issueInput());
    const firstProof = await proofFor(signer, first);
    await sessions.activate({
      confirmationId: SESSION_A,
      sidePanelDocumentId: 'side-panel-document',
      result: firstProof,
      nowMs: ISSUED_AT_MS + 1_000,
    });
    const second = await sessions.issue({
      ...issueInput(otherSigner.address),
      issuedAtMs: ISSUED_AT_MS + 2_000,
      expiresAtMs: ISSUED_AT_MS + 62_000,
      sessionExpiresAtMs: ISSUED_AT_MS + 15 * 60_000,
    });

    expect(second.transcript.confirmationId).toBe(SESSION_B);
    expect(persistence.values.get(SESSION_A)).toMatchObject({
      phase: 'superseded',
      revision: 2,
      supersededByConfirmationId: SESSION_B,
    });
    await expect(
      sessions.activate({
        confirmationId: SESSION_A,
        sidePanelDocumentId: 'side-panel-document',
        result: firstProof,
        nowMs: ISSUED_AT_MS + 3_000,
      }),
    ).rejects.toThrow(/already consumed or revoked/u);
  });

  it('leaves no authority if a replacement write fails after durable supersession', async () => {
    const persistence = new MemoryPersistence();
    const sessions = coordinator(persistence, [SESSION_A, SESSION_B]);
    await sessions.issue(issueInput());
    persistence.failWriteAt = persistence.writes + 2;

    await expect(
      sessions.issue({
        ...issueInput(),
        issuedAtMs: ISSUED_AT_MS + 1_000,
        expiresAtMs: ISSUED_AT_MS + 61_000,
      }),
    ).rejects.toThrow(/write unavailable/u);
    expect(persistence.values.get(SESSION_A)).toMatchObject({
      phase: 'superseded',
      supersededByConfirmationId: SESSION_B,
    });
    expect(persistence.values.has(SESSION_B)).toBe(false);
  });

  it('serializes revoke against activation in both race orders', async () => {
    const firstStorage = new MemoryPersistence();
    const firstSessions = coordinator(firstStorage);
    const firstPending = await firstSessions.issue(issueInput());
    const firstProof = await proofFor(signer, firstPending);
    const activationFirst = await Promise.allSettled([
      firstSessions.activate({
        confirmationId: SESSION_A,
        sidePanelDocumentId: 'side-panel-document',
        result: firstProof,
        nowMs: ISSUED_AT_MS + 1_000,
      }),
      firstSessions.revoke({
        confirmationId: SESSION_A,
        reason: 'USER_REVOKED',
        nowMs: ISSUED_AT_MS + 2_000,
      }),
    ]);
    expect(activationFirst.every((item) => item.status === 'fulfilled')).toBe(true);
    expect(firstStorage.values.get(SESSION_A)).toMatchObject({
      phase: 'revoked',
      previousPhase: 'active',
      revision: 2,
    });

    const secondStorage = new MemoryPersistence();
    const secondSessions = coordinator(secondStorage);
    const secondPending = await secondSessions.issue(issueInput());
    const secondProof = await proofFor(signer, secondPending);
    const revokeFirst = await Promise.allSettled([
      secondSessions.revoke({
        confirmationId: SESSION_A,
        reason: 'USER_REVOKED',
        nowMs: ISSUED_AT_MS + 1_000,
      }),
      secondSessions.activate({
        confirmationId: SESSION_A,
        sidePanelDocumentId: 'side-panel-document',
        result: secondProof,
        nowMs: ISSUED_AT_MS + 2_000,
      }),
    ]);
    expect(revokeFirst[0]?.status).toBe('fulfilled');
    expect(revokeFirst[1]?.status).toBe('rejected');
    expect(secondStorage.values.get(SESSION_A)).toMatchObject({
      phase: 'revoked',
      previousPhase: 'pending',
      revision: 1,
    });
  });

  it('purges hostile key, digest, revision, and signature state without selecting authority', async () => {
    const cases: Array<(record: ActiveAuthenticatedWalletSessionRecord) => unknown> = [
      (record) => ({ ...record, challengeDigestHex: 'f'.repeat(64) }),
      (record) => ({ ...record, revision: 9 }),
      (record) => ({
        ...record,
        proof: { ...record.proof, signatureBase64: bytesToBase64(new Uint8Array(64).fill(4)) },
      }),
      (record) => ({ ...record, unknown: true }),
    ];

    for (const mutate of cases) {
      const { persistence, active } = await activeFixture();
      persistence.values.set(SESSION_A, mutate(active));
      const recreated = coordinator(persistence);
      await expect(
        recreated.requireActivePrelaunch({
          expectedAddress: signer.address,
          binding,
          authenticatedDocument,
          sidePanelDocumentId: 'side-panel-document',
          nowMs: ISSUED_AT_MS + 2_000,
        }),
      ).rejects.toThrow(/malformed proof state/u);
      expect(persistence.values.size).toBe(0);
    }

    const wrongKeyStorage = new MemoryPersistence();
    const { active } = await activeFixture();
    wrongKeyStorage.values.set(SESSION_B, active);
    await expect(
      coordinator(wrongKeyStorage).purgeMalformedOrExpired(ISSUED_AT_MS + 2_000),
    ).resolves.toBeUndefined();
    expect(wrongKeyStorage.values.size).toBe(0);
  });

  it('never returns active authority before a durable write and propagates storage failures', async () => {
    const persistence = new MemoryPersistence();
    const sessions = coordinator(persistence);
    const pending = await sessions.issue(issueInput());
    const result = await proofFor(signer, pending);
    persistence.failWriteAt = persistence.writes + 1;

    await expect(
      sessions.activate({
        confirmationId: SESSION_A,
        sidePanelDocumentId: 'side-panel-document',
        result,
        nowMs: ISSUED_AT_MS + 1_000,
      }),
    ).rejects.toThrow(/write unavailable/u);
    expect(persistence.values.get(SESSION_A)).toMatchObject({ phase: 'pending', revision: 0 });

    persistence.failWriteAt = null;
    persistence.failList = true;
    await expect(
      sessions.requireActivePrelaunch({
        expectedAddress: signer.address,
        binding,
        authenticatedDocument,
        sidePanelDocumentId: 'side-panel-document',
        nowMs: ISSUED_AT_MS + 2_000,
      }),
    ).rejects.toThrow(/list unavailable/u);
  });

  it('rejects a malformed persistence listing without attempting an unsafe cleanup target', async () => {
    let removes = 0;
    const malformedPersistence: AuthenticatedWalletSessionPersistence = {
      read: async () => null,
      write: async () => undefined,
      remove: async () => {
        removes += 1;
      },
      list: async () => [null] as never,
    };
    const sessions = new AuthenticatedWalletSessionCoordinator(malformedPersistence, {
      extensionId: EXTENSION_ID,
      signerOrigin: SIGNER_ORIGIN,
    });

    await expect(
      sessions.requireActivePrelaunch({
        expectedAddress: signer.address,
        binding,
        authenticatedDocument,
        sidePanelDocumentId: 'side-panel-document',
        nowMs: ISSUED_AT_MS,
      }),
    ).rejects.toThrow(/listing is malformed/u);
    expect(removes).toBe(0);
  });

  it('strictly rejects impossible terminal histories before persistence', () => {
    const transcript = {
      protocol: 'desk-wallet-session',
      version: 1,
      action: 'authenticate',
      extensionId: EXTENSION_ID,
      confirmationId: SESSION_A,
      expectedAddress: binding.targetMint,
      signerOrigin: SIGNER_ORIGIN,
      binding,
      authenticatedDocument,
      sidePanelDocumentId: 'side-panel-document',
      issuedAtMs: ISSUED_AT_MS,
      expiresAtMs: CHALLENGE_EXPIRES_AT_MS,
      sessionExpiresAtMs: SESSION_EXPIRES_AT_MS,
      nonceBase64: bytesToBase64(new Uint8Array(32).fill(9)),
    } as const;
    expect(() =>
      AuthenticatedWalletSessionRecordSchema.parse({
        version: 1,
        revision: 2,
        phase: 'revoked',
        previousRevision: 0,
        previousPhase: 'pending',
        transcript,
        challengeDigestHex: 'a'.repeat(64),
        activatedAtMs: null,
        revokedAtMs: ISSUED_AT_MS + 1,
        reason: 'USER_REVOKED',
      }),
    ).toThrow();
  });
});
