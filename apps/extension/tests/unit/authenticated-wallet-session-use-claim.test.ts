import { bytesToBase64, bytesToHex, sha256 } from '@desk/domain';
import {
  createTrustedSignerRequest,
  TRUSTED_SIGNER_PATH,
  TRUSTED_SIGNER_PROTOCOL,
  TRUSTED_SIGNER_PROTOCOL_VERSION,
  TRUSTED_SIGNER_RESUME_PATH,
  type TrustedSignerContext,
  type TrustedSignerDocumentIdentity,
  type TrustedSignerRequest,
} from '@desk/wallet-transport';
import { PublicKey } from '@solana/web3.js';
import { beforeAll, describe, expect, it } from 'vitest';

import type { AuthenticatedDocumentBinding } from '../../src/bridge/authenticated-document';
import {
  AuthenticatedWalletSessionCoordinator,
  validateAuthenticatedWalletSessionRecord,
  type AuthenticatedWalletSessionPersistence,
  type AuthenticatedWalletSessionRecord,
  type ClaimProviderPromptUseInput,
  type UseClaimedAuthenticatedWalletSessionRecord,
} from '../../src/bridge/authenticated-wallet-session';
import {
  walletConfirmationChallengeFromTranscript,
  type WalletContextBinding,
} from '../../src/bridge/wallet-session';

const EXTENSION_ID = 'a'.repeat(32);
const OTHER_EXTENSION_ID = 'b'.repeat(32);
const SIGNER_ORIGIN = 'https://signer.desk.example';
const OTHER_SIGNER_ORIGIN = 'https://other-signer.desk.example';
const SESSION_A = '11111111-1111-4111-8111-111111111111';
const SESSION_B = '22222222-2222-4222-8222-222222222222';
const SESSION_C = '55555555-5555-4555-8555-555555555555';
const REQUEST_A = '33333333-3333-4333-8333-333333333333';
const REQUEST_B = '44444444-4444-4444-8444-444444444444';
const CAPABILITY_A = 'A'.repeat(43);
const CAPABILITY_B = 'B'.repeat(43);
const CLAIM_A = 'C'.repeat(43);
const CLAIM_B = 'D'.repeat(43);
const ISSUED_AT_MS = 1_700_000_000_000;
const ACTIVATED_AT_MS = ISSUED_AT_MS + 1_000;
const PRELAUNCH_VERIFIED_AT_MS = ISSUED_AT_MS + 1_500;
const REQUEST_ISSUED_AT_MS = ISSUED_AT_MS + 2_000;
const CLAIMED_AT_MS = ISSUED_AT_MS + 3_000;
const REQUEST_EXPIRES_AT_MS = ISSUED_AT_MS + 62_000;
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

const signerDocument: TrustedSignerDocumentIdentity = {
  origin: SIGNER_ORIGIN,
  pathname: TRUSTED_SIGNER_RESUME_PATH,
  tabId: 17,
  documentId: 'trusted-signer-resume-document',
  frameId: 0,
  documentLifecycle: 'active',
};

const MESSAGE_BYTES = new TextEncoder().encode('Desk exact reviewed message');
const MESSAGE_BASE64 = bytesToBase64(MESSAGE_BYTES);

type SigningKey = Readonly<{ address: string; privateKey: CryptoKey }>;
let signer: SigningKey;
let otherSigner: SigningKey;
let messageDigestHex: string;

async function signingKey(): Promise<SigningKey> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { address: new PublicKey(publicKey).toBase58(), privateKey: pair.privateKey };
}

beforeAll(async () => {
  [signer, otherSigner, messageDigestHex] = await Promise.all([
    signingKey(),
    signingKey(),
    sha256(MESSAGE_BYTES).then(bytesToHex),
  ]);
});

class MemoryPersistence implements AuthenticatedWalletSessionPersistence {
  readonly values: Map<string, unknown>;
  operations = 0;
  writes = 0;
  readonly removedKeys: string[] = [];
  failWriteBeforeAt: number | null = null;
  failWriteAfterAt: number | null = null;
  beforeWrite: ((record: AuthenticatedWalletSessionRecord) => Promise<void>) | null = null;
  beforeList: (() => Promise<void>) | null = null;

  constructor(values: Map<string, unknown> = new Map()) {
    this.values = values;
  }

  async read(confirmationId: string): Promise<unknown | null> {
    this.operations += 1;
    return this.values.get(confirmationId) ?? null;
  }

  async write(confirmationId: string, record: AuthenticatedWalletSessionRecord): Promise<void> {
    this.operations += 1;
    this.writes += 1;
    if (this.failWriteBeforeAt === this.writes) throw new Error('write unavailable before commit');
    await this.beforeWrite?.(record);
    this.values.set(confirmationId, record);
    if (this.failWriteAfterAt === this.writes) throw new Error('write unavailable after commit');
  }

  async remove(confirmationId: string): Promise<void> {
    this.operations += 1;
    this.removedKeys.push(confirmationId);
    this.values.delete(confirmationId);
  }

  async list(): Promise<readonly { key: string; value: unknown }[]> {
    this.operations += 1;
    await this.beforeList?.();
    return [...this.values].map(([key, value]) => ({ key, value }));
  }
}

function coordinator(
  persistence: AuthenticatedWalletSessionPersistence,
  sessionIds: readonly string[] = [SESSION_A],
  now: () => number = () => CLAIMED_AT_MS,
  config: Readonly<{ extensionId: string; signerOrigin: string }> = {
    extensionId: EXTENSION_ID,
    signerOrigin: SIGNER_ORIGIN,
  },
): AuthenticatedWalletSessionCoordinator {
  let nextId = 0;
  return new AuthenticatedWalletSessionCoordinator(persistence, config, {
    createConfirmationId: () => sessionIds[nextId++] ?? SESSION_B,
    createNonceBase64: () => bytesToBase64(new Uint8Array(32).fill(9)),
    now,
  });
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
    now?: () => number;
    sessionExpiresAtMs?: number;
  } = {},
) {
  const persistence = input.persistence ?? new MemoryPersistence();
  const sessions = coordinator(persistence, input.sessionIds, input.now);
  const pending = await sessions.issue({
    expectedAddress: signer.address,
    binding,
    authenticatedDocument,
    sidePanelDocumentId: 'side-panel-document',
    issuedAtMs: ISSUED_AT_MS,
    expiresAtMs: CHALLENGE_EXPIRES_AT_MS,
    sessionExpiresAtMs: input.sessionExpiresAtMs ?? SESSION_EXPIRES_AT_MS,
  });
  const active = await sessions.activate({
    confirmationId: pending.transcript.confirmationId,
    sidePanelDocumentId: 'side-panel-document',
    result: await proofFor(signer, pending),
    nowMs: ACTIVATED_AT_MS,
  });
  return { persistence, sessions, active };
}

function requestContext(overrides: Partial<TrustedSignerContext> = {}): TrustedSignerContext {
  return {
    extensionId: EXTENSION_ID,
    signerOrigin: SIGNER_ORIGIN,
    signerPath: TRUSTED_SIGNER_PATH,
    marketplaceOrigin: binding.origin,
    marketplaceRouteKey: binding.routeKey,
    marketplaceDocumentId: authenticatedDocument.documentId,
    targetMint: binding.targetMint,
    chain: binding.chain,
    ...overrides,
  };
}

async function signMessageRequest(
  input: {
    requestId?: string;
    capability?: string;
    expectedAddress?: string;
    reviewAction?: 'wallet_confirmation' | 'offer' | 'api_intent';
    context?: TrustedSignerContext;
    issuedAtMs?: number;
    expiresAtMs?: number;
    recoveryExpiresAtMs?: number;
    messageBase64?: string;
    payloadDigestHex?: string;
  } = {},
): Promise<TrustedSignerRequest> {
  return createTrustedSignerRequest({
    protocol: TRUSTED_SIGNER_PROTOCOL,
    version: TRUSTED_SIGNER_PROTOCOL_VERSION,
    requestId: input.requestId ?? REQUEST_A,
    capability: input.capability ?? CAPABILITY_A,
    issuedAtMs: input.issuedAtMs ?? REQUEST_ISSUED_AT_MS,
    expiresAtMs: input.expiresAtMs ?? REQUEST_EXPIRES_AT_MS,
    recoveryExpiresAtMs: input.recoveryExpiresAtMs ?? SESSION_EXPIRES_AT_MS,
    context: input.context ?? requestContext(),
    operation: 'signMessage',
    expectedAddress: input.expectedAddress ?? signer.address,
    reviewAction: input.reviewAction ?? 'offer',
    messageBase64: input.messageBase64 ?? MESSAGE_BASE64,
    payloadDigestHex: input.payloadDigestHex ?? messageDigestHex,
  });
}

async function signTransactionRequest(
  reviewAction: 'alt_lifecycle' | 'create_prep' | 'cancel' | 'atomic_fill' = 'atomic_fill',
): Promise<TrustedSignerRequest> {
  return createTrustedSignerRequest({
    protocol: TRUSTED_SIGNER_PROTOCOL,
    version: TRUSTED_SIGNER_PROTOCOL_VERSION,
    requestId: REQUEST_A,
    capability: CAPABILITY_A,
    issuedAtMs: REQUEST_ISSUED_AT_MS,
    expiresAtMs: REQUEST_EXPIRES_AT_MS,
    recoveryExpiresAtMs: SESSION_EXPIRES_AT_MS,
    context: requestContext(),
    operation: 'signTransaction',
    expectedAddress: signer.address,
    reviewAction,
    transactionBase64: MESSAGE_BASE64,
    transactionKind: 'versioned',
    payloadDigestHex: messageDigestHex,
  });
}

async function connectRequest(): Promise<TrustedSignerRequest> {
  return createTrustedSignerRequest({
    protocol: TRUSTED_SIGNER_PROTOCOL,
    version: TRUSTED_SIGNER_PROTOCOL_VERSION,
    requestId: REQUEST_A,
    capability: CAPABILITY_A,
    issuedAtMs: REQUEST_ISSUED_AT_MS,
    expiresAtMs: REQUEST_EXPIRES_AT_MS,
    recoveryExpiresAtMs: REQUEST_EXPIRES_AT_MS,
    context: requestContext(),
    operation: 'connect',
    expectedAddress: null,
    reviewAction: 'wallet_discovery',
  });
}

function claimInput(
  request: TrustedSignerRequest,
  overrides: Partial<ClaimProviderPromptUseInput> = {},
): ClaimProviderPromptUseInput {
  return {
    confirmationId: SESSION_A,
    expectedAddress: signer.address,
    binding,
    authenticatedDocument,
    sidePanelDocumentId: 'side-panel-document',
    prelaunchVerifiedAtMs: PRELAUNCH_VERIFIED_AT_MS,
    request,
    claimId: CLAIM_A,
    signerDocument,
    nowMs: CLAIMED_AT_MS,
    ...overrides,
  };
}

function mutatedRequest(
  request: TrustedSignerRequest,
  mutate: (request: TrustedSignerRequest) => unknown,
): TrustedSignerRequest {
  return mutate(request) as TrustedSignerRequest;
}

function clockSequence(values: readonly number[]): () => number {
  let index = 0;
  return () => values[Math.min(index++, values.length - 1)]!;
}

async function withRecomputedUseClaimDigest(
  record: UseClaimedAuthenticatedWalletSessionRecord,
  changes: Partial<UseClaimedAuthenticatedWalletSessionRecord['useClaim']>,
): Promise<unknown> {
  const useClaim = { ...record.useClaim, ...changes };
  const canonical = JSON.stringify({
    protocol: 'desk-wallet-session-provider-use',
    version: 1,
    confirmationId: record.transcript.confirmationId,
    sessionRevision: 2,
    previousRevision: 1,
    previousPhase: 'active',
    challengeDigestHex: record.challengeDigestHex,
    activatedAtMs: record.activatedAtMs,
    requestId: useClaim.requestId,
    requestDigestHex: useClaim.requestDigestHex,
    operation: useClaim.operation,
    reviewAction: useClaim.reviewAction,
    payloadDigestHex: useClaim.payloadDigestHex,
    prelaunchVerifiedAtMs: useClaim.prelaunchVerifiedAtMs,
    requestIssuedAtMs: useClaim.requestIssuedAtMs,
    requestExpiresAtMs: useClaim.requestExpiresAtMs,
    requestContext: {
      extensionId: useClaim.requestContext.extensionId,
      signerOrigin: useClaim.requestContext.signerOrigin,
      signerPath: useClaim.requestContext.signerPath,
      marketplaceOrigin: useClaim.requestContext.marketplaceOrigin,
      marketplaceRouteKey: useClaim.requestContext.marketplaceRouteKey,
      marketplaceDocumentId: useClaim.requestContext.marketplaceDocumentId,
      targetMint: useClaim.requestContext.targetMint,
      chain: useClaim.requestContext.chain,
    },
    capabilityDigestHex: useClaim.capabilityDigestHex,
    claimIdDigestHex: useClaim.claimIdDigestHex,
    signerDocument: {
      origin: useClaim.signerDocument.origin,
      pathname: useClaim.signerDocument.pathname,
      tabId: useClaim.signerDocument.tabId,
      documentId: useClaim.signerDocument.documentId,
      frameId: useClaim.signerDocument.frameId,
      documentLifecycle: useClaim.signerDocument.documentLifecycle,
    },
    claimedAtMs: useClaim.claimedAtMs,
  });
  return {
    ...record,
    useClaim: {
      ...useClaim,
      claimDigestHex: bytesToHex(
        await sha256(
          new TextEncoder().encode(`Desk authenticated wallet provider use claim\n${canonical}`),
        ),
      ),
    },
  };
}

describe('authenticated wallet session provider-use claim', () => {
  it('returns a post-write monotonic floor without persisting it into session state', async () => {
    const persistedAtMs = CLAIMED_AT_MS + 2;
    const { persistence, sessions } = await activeFixture({
      now: clockSequence([CLAIMED_AT_MS, CLAIMED_AT_MS + 1, persistedAtMs]),
    });

    const authorization = await sessions.claimProviderPromptUseForAuthorization(
      claimInput(await signMessageRequest()),
    );

    expect(authorization).toMatchObject({
      record: { phase: 'use_claimed', revision: 2 },
      persistedAtMs,
    });
    expect(Object.isFrozen(authorization)).toBe(true);
    expect(persistence.values.get(SESSION_A)).toEqual(authorization.record);
    expect(persistence.values.get(SESSION_A)).not.toHaveProperty('persistedAtMs');
  });

  it('persists the exact one-shot claim before returning and retains no transport secret', async () => {
    const { persistence, sessions } = await activeFixture();
    const request = await signMessageRequest();
    let releaseWrite!: () => void;
    let markWriteEntered!: () => void;
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const writeEntered = new Promise<void>((resolve) => {
      markWriteEntered = resolve;
    });
    persistence.beforeWrite = async (record) => {
      if (record.phase !== 'use_claimed') return;
      markWriteEntered();
      await writeGate;
    };

    let returned = false;
    const pendingClaim = sessions.claimProviderPromptUse(claimInput(request)).then((record) => {
      returned = true;
      return record;
    });
    await writeEntered;
    expect(returned).toBe(false);
    expect(persistence.values.get(SESSION_A)).toMatchObject({ phase: 'active', revision: 1 });

    releaseWrite();
    const claimed = await pendingClaim;
    expect(claimed).toMatchObject({
      phase: 'use_claimed',
      revision: 2,
      useClaim: {
        requestId: REQUEST_A,
        requestDigestHex: request.requestDigestHex,
        operation: 'signMessage',
        reviewAction: 'offer',
        payloadDigestHex: messageDigestHex,
        prelaunchVerifiedAtMs: PRELAUNCH_VERIFIED_AT_MS,
        requestIssuedAtMs: REQUEST_ISSUED_AT_MS,
        requestExpiresAtMs: REQUEST_EXPIRES_AT_MS,
        requestContext: request.body.context,
        signerDocument,
        claimedAtMs: CLAIMED_AT_MS,
      },
    });
    expect(persistence.values.get(SESSION_A)).toEqual(claimed);
    const persistedJson = JSON.stringify(claimed);
    expect(persistedJson).not.toContain(CAPABILITY_A);
    expect(persistedJson).not.toContain(CLAIM_A);
  });

  it.each(['alt_lifecycle', 'create_prep', 'cancel', 'atomic_fill'] as const)(
    'accepts an exact economic signTransaction/%s request',
    async (reviewAction) => {
      const { sessions } = await activeFixture();
      await expect(
        sessions.claimProviderPromptUse(claimInput(await signTransactionRequest(reviewAction))),
      ).resolves.toMatchObject({
        phase: 'use_claimed',
        useClaim: { operation: 'signTransaction', reviewAction },
      });
    },
  );

  it('accepts an exact economic signMessage/api_intent request', async () => {
    const { sessions } = await activeFixture();
    await expect(
      sessions.claimProviderPromptUse(
        claimInput(await signMessageRequest({ reviewAction: 'api_intent' })),
      ),
    ).resolves.toMatchObject({
      phase: 'use_claimed',
      useClaim: { operation: 'signMessage', reviewAction: 'api_intent' },
    });
  });

  it('rejects a signer request whose prompt deadline exceeds the authenticated session', async () => {
    const sessionExpiresAtMs = REQUEST_EXPIRES_AT_MS - 1;
    const { persistence, sessions } = await activeFixture({ sessionExpiresAtMs });

    await expect(
      sessions.claimProviderPromptUse(claimInput(await signMessageRequest())),
    ).rejects.toThrow(/differs|validity window/u);
    expect(persistence.values.get(SESSION_A)).toMatchObject({ phase: 'active', revision: 1 });
  });

  it('rejects sequential replay with both the same and a different request/claim', async () => {
    const { persistence, sessions } = await activeFixture();
    const first = await signMessageRequest();
    await sessions.claimProviderPromptUse(claimInput(first));

    await expect(sessions.claimProviderPromptUse(claimInput(first))).rejects.toThrow(
      /already claimed|unavailable/u,
    );
    const different = await signMessageRequest({
      requestId: REQUEST_B,
      capability: CAPABILITY_B,
      reviewAction: 'api_intent',
    });
    await expect(
      sessions.claimProviderPromptUse(claimInput(different, { claimId: CLAIM_B })),
    ).rejects.toThrow(/already claimed|unavailable/u);
    expect(persistence.values.get(SESSION_A)).toMatchObject({
      phase: 'use_claimed',
      useClaim: { requestId: REQUEST_A },
    });
  });

  it('allows only one concurrent duplicate claim', async () => {
    const { persistence, sessions } = await activeFixture();
    const input = claimInput(await signMessageRequest());
    const results = await Promise.allSettled([
      sessions.claimProviderPromptUse(input),
      sessions.claimProviderPromptUse(input),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect(persistence.values.get(SESSION_A)).toMatchObject({ phase: 'use_claimed', revision: 2 });
  });

  it('serializes claims across coordinator and persistence wrappers over one namespace', async () => {
    const shared = new Map<string, unknown>();
    const firstPersistence = new MemoryPersistence(shared);
    const { sessions: first } = await activeFixture({ persistence: firstPersistence });
    const second = coordinator(new MemoryPersistence(shared), [SESSION_B]);
    const input = claimInput(await signMessageRequest());

    const results = await Promise.allSettled([
      first.claimProviderPromptUse(input),
      second.claimProviderPromptUse(input),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect(shared.get(SESSION_A)).toMatchObject({ phase: 'use_claimed', revision: 2 });
  });

  it('isolates different valid configs during concurrent claim, issue, and purge scans', async () => {
    const shared = new Map<string, unknown>();
    const firstPersistence = new MemoryPersistence(shared);
    const { sessions: first } = await activeFixture({
      persistence: firstPersistence,
      sessionIds: [SESSION_A],
    });
    const secondPersistence = new MemoryPersistence(shared);
    const second = coordinator(secondPersistence, [SESSION_B, SESSION_C], () => CLAIMED_AT_MS, {
      extensionId: OTHER_EXTENSION_ID,
      signerOrigin: OTHER_SIGNER_ORIGIN,
    });
    const secondPending = await second.issue({
      expectedAddress: otherSigner.address,
      binding,
      authenticatedDocument,
      sidePanelDocumentId: 'other-side-panel-document',
      issuedAtMs: ISSUED_AT_MS,
      expiresAtMs: CHALLENGE_EXPIRES_AT_MS,
      sessionExpiresAtMs: SESSION_EXPIRES_AT_MS,
    });
    await second.activate({
      confirmationId: SESSION_B,
      sidePanelDocumentId: 'other-side-panel-document',
      result: await proofFor(otherSigner, secondPending),
      nowMs: ACTIVATED_AT_MS,
    });

    let releaseList!: () => void;
    let markListEntered!: () => void;
    const listGate = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    const listEntered = new Promise<void>((resolve) => {
      markListEntered = resolve;
    });
    firstPersistence.beforeList = async () => {
      firstPersistence.beforeList = null;
      markListEntered();
      await listGate;
    };

    const claim = first.claimProviderPromptUse(claimInput(await signMessageRequest()));
    await listEntered;
    const operationCountsAtGate = {
      first: firstPersistence.operations,
      second: secondPersistence.operations,
    };
    const replacement = second.issue({
      expectedAddress: otherSigner.address,
      binding,
      authenticatedDocument,
      sidePanelDocumentId: 'other-side-panel-document',
      issuedAtMs: CLAIMED_AT_MS,
      expiresAtMs: CLAIMED_AT_MS + 60_000,
      sessionExpiresAtMs: CLAIMED_AT_MS + 15 * 60_000,
    });
    const purgeFirst = first.purgeMalformedOrExpired(CLAIMED_AT_MS);
    const purgeSecond = second.purgeMalformedOrExpired(CLAIMED_AT_MS);
    const completion = Promise.all([claim, replacement, purgeFirst, purgeSecond]);

    await Promise.resolve();
    await Promise.resolve();
    expect(firstPersistence.operations).toBe(operationCountsAtGate.first);
    expect(secondPersistence.operations).toBe(operationCountsAtGate.second);

    releaseList();
    const [claimed, replacementPending] = await completion;
    expect(claimed).toMatchObject({ phase: 'use_claimed', revision: 2 });
    expect(replacementPending).toMatchObject({
      phase: 'pending',
      revision: 0,
      transcript: { confirmationId: SESSION_C, extensionId: OTHER_EXTENSION_ID },
    });
    expect(shared.get(SESSION_A)).toEqual(claimed);
    expect(shared.get(SESSION_B)).toMatchObject({
      phase: 'superseded',
      transcript: { extensionId: OTHER_EXTENSION_ID },
      supersededByConfirmationId: SESSION_C,
    });
    expect(shared.get(SESSION_C)).toEqual(replacementPending);
    expect(firstPersistence.removedKeys).not.toContain(SESSION_B);
    expect(firstPersistence.removedKeys).not.toContain(SESSION_C);
    expect(secondPersistence.removedKeys).not.toContain(SESSION_A);
  });

  it('rejects a generated confirmation-id collision with a foreign valid config record', async () => {
    const shared = new Map<string, unknown>();
    const first = coordinator(new MemoryPersistence(shared), [SESSION_A]);
    const foreignRecord = await first.issue({
      expectedAddress: signer.address,
      binding,
      authenticatedDocument,
      sidePanelDocumentId: 'side-panel-document',
      issuedAtMs: ISSUED_AT_MS,
      expiresAtMs: CHALLENGE_EXPIRES_AT_MS,
      sessionExpiresAtMs: SESSION_EXPIRES_AT_MS,
    });
    const secondPersistence = new MemoryPersistence(shared);
    const colliding = coordinator(secondPersistence, [SESSION_A], () => CLAIMED_AT_MS, {
      extensionId: OTHER_EXTENSION_ID,
      signerOrigin: OTHER_SIGNER_ORIGIN,
    });

    await expect(
      colliding.issue({
        expectedAddress: otherSigner.address,
        binding,
        authenticatedDocument,
        sidePanelDocumentId: 'other-side-panel-document',
        issuedAtMs: ISSUED_AT_MS,
        expiresAtMs: CHALLENGE_EXPIRES_AT_MS,
        sessionExpiresAtMs: SESSION_EXPIRES_AT_MS,
      }),
    ).rejects.toThrow(/identifier already exists/u);
    expect(shared).toEqual(new Map([[SESSION_A, foreignRecord]]));
    expect(secondPersistence.removedKeys).not.toContain(SESSION_A);
  });

  it('rejects every mismatch against the authenticated account and document scope', async () => {
    const request = await signMessageRequest();
    const mismatches: Array<Partial<ClaimProviderPromptUseInput>> = [
      { confirmationId: SESSION_B },
      { expectedAddress: otherSigner.address },
      { binding: { ...binding, tabId: 8 } },
      {
        binding: {
          ...binding,
          origin: 'https://phygitals.com',
          routeKey: 'https://phygitals.com/assets/changed',
        },
      },
      { binding: { ...binding, routeKey: `${binding.routeKey}?changed=1` } },
      { binding: { ...binding, targetMint: otherSigner.address } },
      { binding: { ...binding, chain: 'solana:localnet' } },
      {
        authenticatedDocument: {
          documentId: 'changed-marketplace-document',
          documentEpoch: authenticatedDocument.documentEpoch,
        },
      },
      {
        authenticatedDocument: {
          documentId: authenticatedDocument.documentId,
          documentEpoch: 'changed-marketplace-document',
        },
      },
      { sidePanelDocumentId: 'changed-side-panel-document' },
      { prelaunchVerifiedAtMs: ACTIVATED_AT_MS - 1 },
      { prelaunchVerifiedAtMs: REQUEST_ISSUED_AT_MS + 1 },
    ];

    for (const mismatch of mismatches) {
      const { persistence, sessions } = await activeFixture();
      await expect(
        sessions.claimProviderPromptUse(claimInput(request, mismatch)),
      ).rejects.toThrow();
      expect(persistence.values.get(SESSION_A)).toMatchObject({ phase: 'active', revision: 1 });
    }
  });

  it('rejects every valid but different request context or request account', async () => {
    const requests = [
      await signMessageRequest({ expectedAddress: otherSigner.address }),
      await signMessageRequest({
        context: requestContext({ extensionId: OTHER_EXTENSION_ID }),
      }),
      await signMessageRequest({
        context: requestContext({ signerOrigin: OTHER_SIGNER_ORIGIN }),
      }),
      await signMessageRequest({
        context: requestContext({
          marketplaceOrigin: 'https://phygitals.com',
          marketplaceRouteKey: 'https://phygitals.com/assets/changed',
        }),
      }),
      await signMessageRequest({
        context: requestContext({ marketplaceRouteKey: `${binding.routeKey}?changed=1` }),
      }),
      await signMessageRequest({
        context: requestContext({ marketplaceDocumentId: 'changed-marketplace-document' }),
      }),
      await signMessageRequest({
        context: requestContext({ targetMint: otherSigner.address }),
      }),
      await signMessageRequest({
        context: requestContext({ chain: 'solana:localnet' }),
      }),
      await signMessageRequest({ issuedAtMs: ACTIVATED_AT_MS - 1 }),
    ];

    for (const request of requests) {
      const { persistence, sessions } = await activeFixture();
      await expect(sessions.claimProviderPromptUse(claimInput(request))).rejects.toThrow();
      expect(persistence.values.get(SESSION_A)).toMatchObject({ phase: 'active', revision: 1 });
    }
  });

  it('rejects malformed request, digest, capability, claim, and signer-document fields', async () => {
    const request = await signMessageRequest();
    const malformedInputs: ClaimProviderPromptUseInput[] = [
      claimInput(
        mutatedRequest(request, (current) => ({
          ...current,
          requestDigestHex: 'f'.repeat(64),
        })),
      ),
      claimInput(
        mutatedRequest(request, (current) => ({
          ...current,
          body: { ...current.body, requestId: 'not-a-uuid' },
        })),
      ),
      claimInput(
        mutatedRequest(request, (current) => ({
          ...current,
          body: { ...current.body, capability: 'not-a-capability' },
        })),
      ),
      claimInput(
        mutatedRequest(request, (current) => ({
          ...current,
          body: { ...current.body, payloadDigestHex: 'f'.repeat(64) },
        })),
      ),
      claimInput(request, { claimId: 'not-a-claim' }),
      claimInput(request, { prelaunchVerifiedAtMs: -1 }),
      claimInput(request, { prelaunchVerifiedAtMs: 1.5 }),
      claimInput(request, {
        signerDocument: { ...signerDocument, origin: OTHER_SIGNER_ORIGIN },
      }),
      claimInput(request, {
        signerDocument: {
          ...signerDocument,
          pathname: '/changed/',
        } as unknown as TrustedSignerDocumentIdentity,
      }),
      claimInput(request, {
        signerDocument: { ...signerDocument, tabId: -1 },
      }),
      claimInput(request, {
        signerDocument: { ...signerDocument, documentId: '' },
      }),
      claimInput(request, {
        signerDocument: { ...signerDocument, tabId: binding.tabId },
      }),
      claimInput(request, {
        signerDocument: {
          ...signerDocument,
          documentId: authenticatedDocument.documentId,
        },
      }),
      claimInput(request, {
        signerDocument: { ...signerDocument, documentId: 'side-panel-document' },
      }),
      claimInput(request, {
        signerDocument: {
          ...signerDocument,
          frameId: 1,
        } as unknown as TrustedSignerDocumentIdentity,
      }),
      claimInput(request, {
        signerDocument: {
          ...signerDocument,
          documentLifecycle: 'prerender',
        } as unknown as TrustedSignerDocumentIdentity,
      }),
    ];

    for (const input of malformedInputs) {
      const { persistence, sessions } = await activeFixture();
      await expect(sessions.claimProviderPromptUse(input)).rejects.toThrow();
      expect(persistence.values.get(SESSION_A)).toMatchObject({ phase: 'active', revision: 1 });
    }
  });

  it('rejects connect and wallet-confirmation self-bootstrap without consuming the session', async () => {
    const requests = [
      await connectRequest(),
      await signMessageRequest({ reviewAction: 'wallet_confirmation' }),
    ];

    for (const request of requests) {
      const { persistence, sessions } = await activeFixture();
      await expect(sessions.claimProviderPromptUse(claimInput(request))).rejects.toThrow();
      expect(persistence.values.get(SESSION_A)).toMatchObject({ phase: 'active', revision: 1 });
    }
  });

  it('enforces inclusive request and session expiry boundaries', async () => {
    const beforeRequestExpiry = await activeFixture({
      now: () => REQUEST_EXPIRES_AT_MS - 1,
    });
    const request = await signMessageRequest();
    await expect(
      beforeRequestExpiry.sessions.claimProviderPromptUse(
        claimInput(request, { nowMs: REQUEST_EXPIRES_AT_MS - 1 }),
      ),
    ).resolves.toMatchObject({ phase: 'use_claimed' });

    const atRequestExpiry = await activeFixture();
    await expect(
      atRequestExpiry.sessions.claimProviderPromptUse(
        claimInput(request, { nowMs: REQUEST_EXPIRES_AT_MS }),
      ),
    ).rejects.toThrow();
    expect(atRequestExpiry.persistence.values.get(SESSION_A)).toMatchObject({ phase: 'active' });

    const longRequest = await signMessageRequest({
      issuedAtMs: SESSION_EXPIRES_AT_MS - 60_000,
      expiresAtMs: SESSION_EXPIRES_AT_MS,
      recoveryExpiresAtMs: SESSION_EXPIRES_AT_MS + 60_000,
    });
    const beforeSessionExpiry = await activeFixture({
      now: () => SESSION_EXPIRES_AT_MS - 1,
    });
    await expect(
      beforeSessionExpiry.sessions.claimProviderPromptUse(
        claimInput(longRequest, { nowMs: SESSION_EXPIRES_AT_MS - 1 }),
      ),
    ).resolves.toMatchObject({ phase: 'use_claimed' });

    const atSessionExpiry = await activeFixture({
      now: () => SESSION_EXPIRES_AT_MS,
    });
    await expect(
      atSessionExpiry.sessions.claimProviderPromptUse(
        claimInput(longRequest, { nowMs: SESSION_EXPIRES_AT_MS }),
      ),
    ).rejects.toThrow();
    expect(atSessionExpiry.persistence.values.get(SESSION_A)).toMatchObject({ phase: 'active' });
  });

  it('preserves valid state when the claim clock rolls back', async () => {
    const { persistence, sessions } = await activeFixture();
    const request = await signMessageRequest({
      issuedAtMs: ACTIVATED_AT_MS - 500,
      expiresAtMs: REQUEST_EXPIRES_AT_MS,
    });
    await expect(
      sessions.claimProviderPromptUse(claimInput(request, { nowMs: ACTIVATED_AT_MS - 500 })),
    ).rejects.toThrow(/future/u);
    expect(persistence.values.get(SESSION_A)).toMatchObject({ phase: 'active', revision: 1 });
  });

  it('rejects a request that has not yet been issued without mutating active state', async () => {
    const { persistence, sessions } = await activeFixture({
      now: () => REQUEST_ISSUED_AT_MS - 1,
    });
    await expect(
      sessions.claimProviderPromptUse(
        claimInput(await signMessageRequest(), { nowMs: REQUEST_ISSUED_AT_MS - 1 }),
      ),
    ).rejects.toThrow();
    expect(persistence.values.get(SESSION_A)).toMatchObject({ phase: 'active', revision: 1 });
  });

  it.each([
    {
      boundary: 'request',
      request: () => signMessageRequest(),
      clock: [CLAIMED_AT_MS, REQUEST_EXPIRES_AT_MS],
      inputNowMs: CLAIMED_AT_MS,
    },
    {
      boundary: 'session',
      request: () =>
        signMessageRequest({
          expiresAtMs: SESSION_EXPIRES_AT_MS,
          recoveryExpiresAtMs: SESSION_EXPIRES_AT_MS + 1,
          issuedAtMs: SESSION_EXPIRES_AT_MS - 60_000,
        }),
      clock: [SESSION_EXPIRES_AT_MS - 30_000, SESSION_EXPIRES_AT_MS],
      inputNowMs: SESSION_EXPIRES_AT_MS - 30_000,
    },
  ])(
    'rechecks the fresh clock at the exact $boundary expiry before the claim write',
    async ({ request: createRequest, clock, inputNowMs }) => {
      const { persistence, sessions } = await activeFixture({ now: clockSequence(clock) });
      await expect(
        sessions.claimProviderPromptUse(claimInput(await createRequest(), { nowMs: inputNowMs })),
      ).rejects.toThrow(/expired/u);
      expect(persistence.writes).toBe(2);
      expect(persistence.values.get(SESSION_A)).toMatchObject({ phase: 'active', revision: 1 });
    },
  );

  it('preserves active state when the fresh clock rolls back before persistence', async () => {
    const { persistence, sessions } = await activeFixture({
      now: clockSequence([CLAIMED_AT_MS, CLAIMED_AT_MS - 1]),
    });
    await expect(
      sessions.claimProviderPromptUse(claimInput(await signMessageRequest())),
    ).rejects.toThrow(/moved backwards/u);
    expect(persistence.writes).toBe(2);
    expect(persistence.values.get(SESSION_A)).toMatchObject({ phase: 'active', revision: 1 });
  });

  it('burns the claim if the fresh clock reaches expiry immediately after persistence', async () => {
    const { persistence, sessions } = await activeFixture({
      now: clockSequence([CLAIMED_AT_MS, CLAIMED_AT_MS, REQUEST_EXPIRES_AT_MS]),
    });
    const request = await signMessageRequest();
    await expect(sessions.claimProviderPromptUse(claimInput(request))).rejects.toThrow(
      /expired while/u,
    );
    expect(persistence.values.get(SESSION_A)).toMatchObject({
      phase: 'use_claimed',
      revision: 2,
    });
    await expect(sessions.claimProviderPromptUse(claimInput(request))).rejects.toThrow();
  });

  it('burns the claim if the fresh clock rolls back immediately after persistence', async () => {
    const { persistence, sessions } = await activeFixture({
      now: clockSequence([CLAIMED_AT_MS, CLAIMED_AT_MS, CLAIMED_AT_MS - 1]),
    });
    const request = await signMessageRequest();
    await expect(sessions.claimProviderPromptUse(claimInput(request))).rejects.toThrow(
      /moved backwards during persistence/u,
    );
    expect(persistence.values.get(SESSION_A)).toMatchObject({
      phase: 'use_claimed',
      revision: 2,
    });
    await expect(sessions.claimProviderPromptUse(claimInput(request))).rejects.toThrow();
  });

  it('serializes claim versus revoke in both orders and never erases an admitted use', async () => {
    const claimFirst = await activeFixture();
    const request = await signMessageRequest();
    const firstResults = await Promise.allSettled([
      claimFirst.sessions.claimProviderPromptUse(claimInput(request)),
      claimFirst.sessions.revoke({
        confirmationId: SESSION_A,
        reason: 'USER_REVOKED',
        nowMs: CLAIMED_AT_MS + 1,
      }),
    ]);
    expect(firstResults[0]?.status).toBe('fulfilled');
    expect(firstResults[1]?.status).toBe('rejected');
    expect(claimFirst.persistence.values.get(SESSION_A)).toMatchObject({ phase: 'use_claimed' });

    const revokeFirst = await activeFixture();
    const secondResults = await Promise.allSettled([
      revokeFirst.sessions.revoke({
        confirmationId: SESSION_A,
        reason: 'USER_REVOKED',
        nowMs: CLAIMED_AT_MS - 1,
      }),
      revokeFirst.sessions.claimProviderPromptUse(claimInput(request)),
    ]);
    expect(secondResults[0]?.status).toBe('fulfilled');
    expect(secondResults[1]?.status).toBe('rejected');
    expect(revokeFirst.persistence.values.get(SESSION_A)).toMatchObject({ phase: 'revoked' });
  });

  it('purges an irreversible use claim when revoke observes exact session expiry', async () => {
    const { persistence, sessions } = await activeFixture();
    await sessions.claimProviderPromptUse(claimInput(await signMessageRequest()));

    await expect(
      sessions.revoke({
        confirmationId: SESSION_A,
        reason: 'USER_REVOKED',
        nowMs: SESSION_EXPIRES_AT_MS,
      }),
    ).rejects.toThrow(/expired before revocation/u);
    expect(persistence.values.has(SESSION_A)).toBe(false);
  });

  it('serializes a claim against replacement issue/supersession in both orders', async () => {
    const claimFirst = await activeFixture({ sessionIds: [SESSION_A, SESSION_B] });
    const request = await signMessageRequest();
    const replacementInput = {
      expectedAddress: otherSigner.address,
      binding,
      authenticatedDocument,
      sidePanelDocumentId: 'replacement-side-panel-document',
      issuedAtMs: CLAIMED_AT_MS + 1,
      expiresAtMs: CLAIMED_AT_MS + 60_001,
      sessionExpiresAtMs: SESSION_EXPIRES_AT_MS,
    } as const;
    const firstResults = await Promise.allSettled([
      claimFirst.sessions.claimProviderPromptUse(claimInput(request)),
      claimFirst.sessions.issue(replacementInput),
    ]);
    expect(firstResults[0]?.status).toBe('fulfilled');
    expect(firstResults[1]?.status).toBe('rejected');
    expect(claimFirst.persistence.values.get(SESSION_A)).toMatchObject({ phase: 'use_claimed' });
    expect(claimFirst.persistence.values.has(SESSION_B)).toBe(false);

    const issueFirst = await activeFixture({ sessionIds: [SESSION_A, SESSION_B] });
    const secondResults = await Promise.allSettled([
      issueFirst.sessions.issue(replacementInput),
      issueFirst.sessions.claimProviderPromptUse(claimInput(request, { nowMs: CLAIMED_AT_MS + 2 })),
    ]);
    expect(secondResults[0]?.status).toBe('fulfilled');
    expect(secondResults[1]?.status).toBe('rejected');
    expect(issueFirst.persistence.values.get(SESSION_A)).toMatchObject({
      phase: 'superseded',
      supersededByConfirmationId: SESSION_B,
    });
    expect(issueFirst.persistence.values.get(SESSION_B)).toMatchObject({ phase: 'pending' });
  });

  it('fails closed on pre-commit write failure and allows only a provably uncommitted retry', async () => {
    const { persistence, sessions } = await activeFixture();
    const request = await signMessageRequest();
    persistence.failWriteBeforeAt = persistence.writes + 1;

    await expect(sessions.claimProviderPromptUse(claimInput(request))).rejects.toThrow(
      /before commit/u,
    );
    expect(persistence.values.get(SESSION_A)).toMatchObject({ phase: 'active', revision: 1 });

    persistence.failWriteBeforeAt = null;
    await expect(sessions.claimProviderPromptUse(claimInput(request))).resolves.toMatchObject({
      phase: 'use_claimed',
    });
  });

  it('treats an after-commit write failure as ambiguous and rejects every retry', async () => {
    const { persistence, sessions } = await activeFixture();
    const request = await signMessageRequest();
    persistence.failWriteAfterAt = persistence.writes + 1;

    await expect(sessions.claimProviderPromptUse(claimInput(request))).rejects.toThrow(
      /after commit/u,
    );
    expect(persistence.values.get(SESSION_A)).toMatchObject({ phase: 'use_claimed', revision: 2 });

    persistence.failWriteAfterAt = null;
    await expect(sessions.claimProviderPromptUse(claimInput(request))).rejects.toThrow(
      /already claimed|unavailable/u,
    );
    expect(persistence.values.get(SESSION_A)).toMatchObject({ phase: 'use_claimed', revision: 2 });
  });

  it('rejects and purges hostile persisted use-claim proof, digest, revision, context, and history', async () => {
    const fixture = await activeFixture();
    const claimed = await fixture.sessions.claimProviderPromptUse(
      claimInput(await signMessageRequest()),
    );
    const mutations: Array<
      (record: UseClaimedAuthenticatedWalletSessionRecord) => unknown | Promise<unknown>
    > = [
      (record) => ({ ...record, revision: 1 }),
      (record) => ({ ...record, previousRevision: 0 }),
      (record) => ({ ...record, previousPhase: 'pending' }),
      (record) => ({ ...record, challengeDigestHex: 'f'.repeat(64) }),
      (record) => ({ ...record, activatedAtMs: record.transcript.expiresAtMs }),
      (record) => ({
        ...record,
        proof: { ...record.proof, signatureBase64: bytesToBase64(new Uint8Array(64).fill(7)) },
      }),
      (record) => ({
        ...record,
        useClaim: { ...record.useClaim, requestId: REQUEST_B },
      }),
      (record) => withRecomputedUseClaimDigest(record, { operation: 'signTransaction' }),
      (record) => ({
        ...record,
        useClaim: { ...record.useClaim, reviewAction: 'api_intent' },
      }),
      (record) => ({
        ...record,
        useClaim: { ...record.useClaim, requestDigestHex: 'f'.repeat(64) },
      }),
      (record) => ({
        ...record,
        useClaim: { ...record.useClaim, payloadDigestHex: 'f'.repeat(64) },
      }),
      (record) => ({
        ...record,
        useClaim: { ...record.useClaim, capabilityDigestHex: 'f'.repeat(64) },
      }),
      (record) => ({
        ...record,
        useClaim: { ...record.useClaim, claimIdDigestHex: 'f'.repeat(64) },
      }),
      (record) => ({
        ...record,
        useClaim: { ...record.useClaim, claimDigestHex: 'f'.repeat(64) },
      }),
      (record) =>
        withRecomputedUseClaimDigest(record, {
          requestContext: {
            ...record.useClaim.requestContext,
            marketplaceDocumentId: 'changed-marketplace-document',
          },
        }),
      (record) => ({
        ...record,
        useClaim: {
          ...record.useClaim,
          signerDocument: {
            ...record.useClaim.signerDocument,
            documentId: 'changed-signer-document',
          },
        },
      }),
      (record) =>
        withRecomputedUseClaimDigest(record, {
          signerDocument: { ...record.useClaim.signerDocument, tabId: binding.tabId },
        }),
      (record) =>
        withRecomputedUseClaimDigest(record, {
          signerDocument: {
            ...record.useClaim.signerDocument,
            documentId: authenticatedDocument.documentId,
          },
        }),
      (record) =>
        withRecomputedUseClaimDigest(record, {
          signerDocument: {
            ...record.useClaim.signerDocument,
            documentId: 'side-panel-document',
          },
        }),
      (record) =>
        withRecomputedUseClaimDigest(record, {
          prelaunchVerifiedAtMs: record.activatedAtMs - 1,
        }),
      (record) =>
        withRecomputedUseClaimDigest(record, {
          prelaunchVerifiedAtMs: record.useClaim.requestIssuedAtMs + 1,
        }),
      (record) =>
        withRecomputedUseClaimDigest(record, {
          requestIssuedAtMs: record.activatedAtMs - 1,
        }),
      (record) =>
        withRecomputedUseClaimDigest(record, {
          requestExpiresAtMs: record.useClaim.requestIssuedAtMs,
        }),
      (record) =>
        withRecomputedUseClaimDigest(record, {
          claimedAtMs: record.useClaim.requestIssuedAtMs - 1,
        }),
      (record) =>
        withRecomputedUseClaimDigest(record, {
          claimedAtMs: record.useClaim.requestExpiresAtMs,
        }),
    ];

    for (const mutate of mutations) {
      const persistence = new MemoryPersistence(new Map([[SESSION_A, await mutate(claimed)]]));
      await expect(
        coordinator(persistence).purgeMalformedOrExpired(CLAIMED_AT_MS + 1),
      ).resolves.toBeUndefined();
      expect(persistence.values.size).toBe(0);
    }
  });

  it('revalidates both wallet proof and use-claim digest after worker recreation', async () => {
    const { persistence, sessions } = await activeFixture();
    const request = await signMessageRequest();
    const claimed = await sessions.claimProviderPromptUse(claimInput(request));
    const recreated = coordinator(new MemoryPersistence(persistence.values), [SESSION_B]);

    await expect(
      validateAuthenticatedWalletSessionRecord(claimed, {
        extensionId: EXTENSION_ID,
        signerOrigin: SIGNER_ORIGIN,
        nowMs: CLAIMED_AT_MS + 1,
      }),
    ).resolves.toEqual(claimed);
    await expect(recreated.purgeMalformedOrExpired(CLAIMED_AT_MS + 1)).resolves.toBeUndefined();
    await expect(recreated.claimProviderPromptUse(claimInput(request))).rejects.toThrow(
      /already claimed|unavailable/u,
    );
    expect(persistence.values.get(SESSION_A)).toEqual(claimed);
  });

  it('treats a future persisted claim as clock rollback and preserves it for later validation', async () => {
    const { persistence, sessions } = await activeFixture();
    const claimed = await sessions.claimProviderPromptUse(claimInput(await signMessageRequest()));
    const recreated = coordinator(new MemoryPersistence(persistence.values));

    await expect(
      recreated.purgeMalformedOrExpired(claimed.useClaim.claimedAtMs - 1),
    ).rejects.toThrow(/claim is in the future/u);
    expect(persistence.values.get(SESSION_A)).toEqual(claimed);
  });
});
