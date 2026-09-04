import { bytesToBase64, bytesToHex, sha256 } from '@desk/domain';
import {
  createTrustedSignerRequest,
  trustedSignerLaunchUrl,
  trustedSignerResumeDigest,
  trustedSignerResumeUrl,
  TrustedSignerCapabilityRecordSchema,
  TrustedSignerExternalResponseSchema,
  type TrustedSignerContext,
  type TrustedSignerDocumentIdentity,
  type TrustedSignerExternalMessage,
  type TrustedSignerExternalResponse,
  type TrustedSignerRequest,
} from '@desk/wallet-transport';
import { PublicKey } from '@solana/web3.js';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import type { AuthenticatedDocumentBinding } from '../../src/bridge/authenticated-document';
import {
  claimAuthenticatedWalletPromptUse,
  type ClaimAuthenticatedWalletPromptUseInput,
} from '../../src/bridge/authenticated-wallet-session-prompt-authorization';
import {
  AuthenticatedWalletSessionCoordinator,
  type AuthenticatedWalletSessionPersistence,
  type AuthenticatedWalletSessionPrelaunchSnapshot,
  type AuthenticatedWalletSessionRecord,
} from '../../src/bridge/authenticated-wallet-session';
import {
  installTrustedSignerRuntime,
  type TrustedSignerExternalListener,
  type TrustedSignerExternalMessageEvent,
  type TrustedSignerPromptStartedAuthorizer,
} from '../../src/bridge/trusted-signer-runtime';
import {
  TRUSTED_SIGNER_SESSION_STORAGE_PREFIX,
  type TrustedSignerSessionStorageArea,
} from '../../src/bridge/trusted-signer-session-store';
import {
  walletConfirmationChallengeFromTranscript,
  type WalletContextBinding,
} from '../../src/bridge/wallet-session';

const EXTENSION_ID = 'a'.repeat(32);
const SIGNER_ORIGIN = 'https://signer.desk.example';
const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const REQUEST_ID = '22222222-2222-4222-8222-222222222222';
const CAPABILITY = 'A'.repeat(43);
const OTHER_CAPABILITY = 'B'.repeat(43);
const CLAIM_ID = 'C'.repeat(43);
const SESSION_ISSUED_AT_MS = 1_700_000_000_000;
const SESSION_ACTIVATED_AT_MS = SESSION_ISSUED_AT_MS + 1_000;
const REQUEST_ISSUED_AT_MS = SESSION_ISSUED_AT_MS + 2_000;
const PROMPT_STARTED_AT_MS = SESSION_ISSUED_AT_MS + 3_000;
const REQUEST_EXPIRES_AT_MS = SESSION_ISSUED_AT_MS + 62_000;
const SESSION_EXPIRES_AT_MS = SESSION_ISSUED_AT_MS + 15 * 60_000;
const MARKETPLACE_TAB_ID = 7;
const SIGNER_TAB_ID = 17;
const SIDE_PANEL_DOCUMENT_ID = 'side-panel-document';
const MARKETPLACE_DOCUMENT_ID = 'marketplace-document';
const SIGNER_DOCUMENT_ID = 'trusted-signer-resume-document';
const MESSAGE_BYTES = new TextEncoder().encode('Desk exact reviewed prompt message');
const MESSAGE_BASE64 = bytesToBase64(MESSAGE_BYTES);

const binding: WalletContextBinding = {
  tabId: MARKETPLACE_TAB_ID,
  origin: 'https://collectorcrypt.com',
  routeKey: 'https://collectorcrypt.com/assets/solana/49DHPHUUkpUkUcsF7CgTTnfJjabQgGzPzZke54vXC197',
  targetMint: '49DHPHUUkpUkUcsF7CgTTnfJjabQgGzPzZke54vXC197',
  chain: 'solana:devnet',
};

const authenticatedDocument: AuthenticatedDocumentBinding = {
  documentId: MARKETPLACE_DOCUMENT_ID,
  documentEpoch: MARKETPLACE_DOCUMENT_ID,
};

const signerDocument: TrustedSignerDocumentIdentity = {
  origin: SIGNER_ORIGIN,
  pathname: '/extension-wallet/v1/resume/',
  tabId: SIGNER_TAB_ID,
  documentId: SIGNER_DOCUMENT_ID,
  frameId: 0,
  documentLifecycle: 'active',
};

type SigningKey = Readonly<{ address: string; privateKey: CryptoKey }>;
let signer: SigningKey;
let otherSigner: SigningKey;
let messageDigestHex: string;

beforeAll(async () => {
  const [first, second, digest] = await Promise.all([
    crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']),
    crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']),
    sha256(MESSAGE_BYTES).then(bytesToHex),
  ]);
  const firstPair = first as CryptoKeyPair;
  const secondPair = second as CryptoKeyPair;
  const [firstPublicKey, secondPublicKey] = await Promise.all([
    crypto.subtle.exportKey('raw', firstPair.publicKey),
    crypto.subtle.exportKey('raw', secondPair.publicKey),
  ]);
  signer = {
    address: new PublicKey(new Uint8Array(firstPublicKey)).toBase58(),
    privateKey: firstPair.privateKey,
  };
  otherSigner = {
    address: new PublicKey(new Uint8Array(secondPublicKey)).toBase58(),
    privateKey: secondPair.privateKey,
  };
  messageDigestHex = digest;
});

class MemoryWalletPersistence implements AuthenticatedWalletSessionPersistence {
  readonly values = new Map<string, unknown>();
  writes = 0;
  afterWrite: ((record: AuthenticatedWalletSessionRecord) => void | Promise<void>) | null = null;

  async read(confirmationId: string): Promise<unknown | null> {
    return this.values.get(confirmationId) ?? null;
  }

  async write(confirmationId: string, record: AuthenticatedWalletSessionRecord): Promise<void> {
    this.writes += 1;
    this.values.set(confirmationId, record);
    await this.afterWrite?.(record);
  }

  async remove(confirmationId: string): Promise<void> {
    this.values.delete(confirmationId);
  }

  async list(): Promise<readonly { key: string; value: unknown }[]> {
    return [...this.values].map(([key, value]) => ({ key, value }));
  }
}

function walletSessions(
  persistence: AuthenticatedWalletSessionPersistence,
  now: () => number = () => PROMPT_STARTED_AT_MS,
): AuthenticatedWalletSessionCoordinator {
  return new AuthenticatedWalletSessionCoordinator(
    persistence,
    { extensionId: EXTENSION_ID, signerOrigin: SIGNER_ORIGIN },
    {
      createConfirmationId: () => SESSION_ID,
      createNonceBase64: () => bytesToBase64(new Uint8Array(32).fill(9)),
      now,
    },
  );
}

async function walletProof(
  record: Extract<AuthenticatedWalletSessionRecord, { phase: 'pending' }>,
) {
  const challenge = walletConfirmationChallengeFromTranscript(record.transcript);
  const ownedMessage = new Uint8Array(challenge.message.length);
  ownedMessage.set(challenge.message);
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: 'Ed25519' }, signer.privateKey, ownedMessage.buffer),
  );
  return {
    address: signer.address,
    signedMessageBase64: challenge.messageBase64,
    signatureBase64: bytesToBase64(signature),
  };
}

async function activeWalletSession(
  sessionExpiresAtMs = SESSION_EXPIRES_AT_MS,
  now: () => number = () => PROMPT_STARTED_AT_MS,
) {
  const persistence = new MemoryWalletPersistence();
  const sessions = walletSessions(persistence, now);
  const pending = await sessions.issue({
    expectedAddress: signer.address,
    binding,
    authenticatedDocument,
    sidePanelDocumentId: SIDE_PANEL_DOCUMENT_ID,
    issuedAtMs: SESSION_ISSUED_AT_MS,
    expiresAtMs: Math.min(SESSION_ISSUED_AT_MS + 60_000, sessionExpiresAtMs),
    sessionExpiresAtMs,
  });
  await sessions.activate({
    confirmationId: SESSION_ID,
    sidePanelDocumentId: SIDE_PANEL_DOCUMENT_ID,
    result: await walletProof(pending),
    nowMs: SESSION_ACTIVATED_AT_MS,
  });
  const session = await sessions.requireActivePrelaunch({
    expectedAddress: signer.address,
    binding,
    authenticatedDocument,
    sidePanelDocumentId: SIDE_PANEL_DOCUMENT_ID,
    nowMs: REQUEST_ISSUED_AT_MS,
  });
  return { persistence, sessions, session };
}

function requestContext(overrides: Partial<TrustedSignerContext> = {}): TrustedSignerContext {
  return {
    extensionId: EXTENSION_ID,
    signerOrigin: SIGNER_ORIGIN,
    signerPath: '/extension-wallet/v1/',
    marketplaceOrigin: binding.origin,
    marketplaceRouteKey: binding.routeKey,
    marketplaceDocumentId: authenticatedDocument.documentId,
    targetMint: binding.targetMint,
    chain: binding.chain,
    ...overrides,
  };
}

async function economicRequest(
  overrides: Partial<{
    capability: string;
    expectedAddress: string;
    context: TrustedSignerContext;
    expiresAtMs: number;
  }> = {},
): Promise<TrustedSignerRequest> {
  return createTrustedSignerRequest({
    protocol: 'desk-trusted-wallet',
    version: 1,
    requestId: REQUEST_ID,
    capability: overrides.capability ?? CAPABILITY,
    issuedAtMs: REQUEST_ISSUED_AT_MS,
    expiresAtMs: overrides.expiresAtMs ?? REQUEST_EXPIRES_AT_MS,
    recoveryExpiresAtMs: SESSION_EXPIRES_AT_MS,
    context: overrides.context ?? requestContext(),
    operation: 'signMessage',
    expectedAddress: overrides.expectedAddress ?? signer.address,
    reviewAction: 'offer',
    messageBase64: MESSAGE_BASE64,
    payloadDigestHex: messageDigestHex,
  });
}

function promptInput(
  session: AuthenticatedWalletSessionPrelaunchSnapshot,
  request: TrustedSignerRequest,
  overrides: Partial<ClaimAuthenticatedWalletPromptUseInput> = {},
): ClaimAuthenticatedWalletPromptUseInput {
  return {
    session,
    request,
    claimId: CLAIM_ID,
    signerDocument,
    expectedSignerTabId: SIGNER_TAB_ID,
    nowMs: PROMPT_STARTED_AT_MS,
    ...overrides,
  };
}

class MemoryTrustedSignerStorage implements TrustedSignerSessionStorageArea {
  readonly values: Record<string, unknown> = {};
  failPromptStartedWrite = false;
  beforePromptStartedWrite: (() => Promise<void>) | null = null;

  async get(keys: string | string[] | null): Promise<Record<string, unknown>> {
    if (keys === null) return { ...this.values };
    const result: Record<string, unknown> = {};
    for (const key of typeof keys === 'string' ? [keys] : keys) {
      if (Object.prototype.hasOwnProperty.call(this.values, key)) result[key] = this.values[key];
    }
    return result;
  }

  async set(items: Record<string, unknown>): Promise<void> {
    const writesPromptStarted = Object.values(items).some(
      (value) =>
        typeof value === 'object' &&
        value !== null &&
        'phase' in value &&
        value.phase === 'prompt_started',
    );
    if (writesPromptStarted) await this.beforePromptStartedWrite?.();
    if (this.failPromptStartedWrite && writesPromptStarted) {
      throw new Error('prompt_started write failed');
    }
    Object.assign(this.values, items);
  }

  async remove(keys: string | string[]): Promise<void> {
    for (const key of typeof keys === 'string' ? [keys] : keys) delete this.values[key];
  }

  async setAccessLevel(): Promise<void> {}
}

class ExternalMessageEvent implements TrustedSignerExternalMessageEvent {
  readonly listeners = new Set<TrustedSignerExternalListener>();

  addListener(listener: TrustedSignerExternalListener): void {
    this.listeners.add(listener);
  }

  removeListener(listener: TrustedSignerExternalListener): void {
    this.listeners.delete(listener);
  }
}

async function dispatch(
  event: ExternalMessageEvent,
  message: unknown,
  sender: chrome.runtime.MessageSender,
): Promise<TrustedSignerExternalResponse> {
  const listener = [...event.listeners][0];
  if (listener === undefined) throw new Error('Trusted signer listener is not installed');
  return new Promise((resolve) => {
    expect(
      listener(message, sender, (rawResponse) => {
        resolve(TrustedSignerExternalResponseSchema.parse(rawResponse));
      }),
    ).toBe(true);
  });
}

function launchSender(): chrome.runtime.MessageSender {
  return {
    origin: SIGNER_ORIGIN,
    url: trustedSignerLaunchUrl({
      signerOrigin: SIGNER_ORIGIN,
      extensionId: EXTENSION_ID,
      capability: CAPABILITY,
    }),
    tab: { id: SIGNER_TAB_ID } as chrome.tabs.Tab,
    frameId: 0,
    documentId: 'trusted-signer-launch-document',
    documentLifecycle: 'active',
  };
}

async function resumeSender(): Promise<chrome.runtime.MessageSender> {
  return {
    ...launchSender(),
    url: trustedSignerResumeUrl({
      signerOrigin: SIGNER_ORIGIN,
      extensionId: EXTENSION_ID,
      resumeDigestHex: await trustedSignerResumeDigest(CAPABILITY),
    }),
    documentId: SIGNER_DOCUMENT_ID,
  };
}

async function trustedSignerHarness(input: {
  request: TrustedSignerRequest;
  now: () => number;
  authorizePromptStarted: TrustedSignerPromptStartedAuthorizer;
}) {
  const storage = new MemoryTrustedSignerStorage();
  const event = new ExternalMessageEvent();
  const runtime = installTrustedSignerRuntime({
    configuredSignerOrigin: SIGNER_ORIGIN,
    extensionId: EXTENSION_ID,
    storageSession: storage,
    onMessageExternal: event,
    authorizePromptStarted: input.authorizePromptStarted,
    now: input.now,
    createClaimId: () => CLAIM_ID,
  });
  if (runtime === null) throw new Error('Expected configured trusted signer runtime');
  await runtime.ready();
  await runtime.issue({
    request: input.request,
    expectedSignerTabId: SIGNER_TAB_ID,
    nowMs: REQUEST_ISSUED_AT_MS,
  });
  await dispatch(
    event,
    {
      protocol: 'desk-trusted-wallet',
      version: 1,
      type: 'TRUSTED_SIGNER_SECRET_HELLO',
      capability: CAPABILITY,
    },
    launchSender(),
  );
  const claimed = await dispatch(
    event,
    {
      protocol: 'desk-trusted-wallet',
      version: 1,
      type: 'TRUSTED_SIGNER_RESUME',
      resumeDigestHex: await trustedSignerResumeDigest(CAPABILITY),
    },
    await resumeSender(),
  );
  if (claimed.type !== 'TRUSTED_SIGNER_CLAIMED') throw new Error('Expected claimed request');
  const prompt: TrustedSignerExternalMessage = {
    protocol: 'desk-trusted-wallet',
    version: 1,
    type: 'TRUSTED_SIGNER_PROMPT_STARTED',
    expectedRevision: 2,
    capability: CAPABILITY,
    requestId: input.request.body.requestId,
    requestDigestHex: input.request.requestDigestHex,
    claimId: claimed.claimId,
  };
  return { storage, event, runtime, prompt, sender: await resumeSender() };
}

function storedCapability(storage: MemoryTrustedSignerStorage) {
  return TrustedSignerCapabilityRecordSchema.parse(
    storage.values[`${TRUSTED_SIGNER_SESSION_STORAGE_PREFIX}${CAPABILITY}`],
  );
}

describe('authenticated wallet session PROMPT_STARTED authorization', () => {
  it('durably claims one exact live request and retains only capability and claim digests', async () => {
    const { persistence, sessions, session } = await activeWalletSession();
    const request = await economicRequest();
    const claim = vi.spyOn(sessions, 'claimProviderPromptUseForAuthorization');

    const claimed = await claimAuthenticatedWalletPromptUse(
      sessions,
      promptInput(session, request),
    );

    expect(claim).toHaveBeenCalledOnce();
    expect(claimed).toMatchObject({
      persistedAtMs: PROMPT_STARTED_AT_MS,
      record: {
        phase: 'use_claimed',
        revision: 2,
        previousRevision: 1,
        previousPhase: 'active',
        transcript: { confirmationId: SESSION_ID },
        useClaim: {
          requestId: REQUEST_ID,
          requestDigestHex: request.requestDigestHex,
          signerDocument,
          prelaunchVerifiedAtMs: session.prelaunchVerifiedAtMs,
          claimedAtMs: PROMPT_STARTED_AT_MS,
        },
      },
    });
    expect(claimed.record.useClaim.capabilityDigestHex).toBe(
      bytesToHex(await sha256(new TextEncoder().encode(CAPABILITY))),
    );
    expect(claimed.record.useClaim.claimIdDigestHex).toBe(
      bytesToHex(await sha256(new TextEncoder().encode(CLAIM_ID))),
    );
    expect(persistence.values.get(SESSION_ID)).toEqual(claimed.record);
    expect(persistence.writes).toBe(3);
    expect(JSON.stringify(claimed)).not.toContain(CAPABILITY);
    expect(JSON.stringify(claimed)).not.toContain(CLAIM_ID);
  });

  it.each([
    ['non-active snapshot revision', { session: { revision: 0 } }],
    ['different expected signer tab', { expectedSignerTabId: SIGNER_TAB_ID + 1 }],
    ['prelaunch clock rollback', { nowMs: REQUEST_ISSUED_AT_MS - 1 }],
    ['inclusive session expiry', { nowMs: SESSION_EXPIRES_AT_MS }],
  ] as const)('rejects %s before delegating to the session core', async (_label, change) => {
    const { sessions, session } = await activeWalletSession();
    const request = await economicRequest();
    const claim = vi.spyOn(sessions, 'claimProviderPromptUseForAuthorization');
    const changedSession = 'session' in change ? { ...session, ...change.session } : session;

    await expect(
      claimAuthenticatedWalletPromptUse(sessions, {
        ...promptInput(changedSession, request),
        ...('expectedSignerTabId' in change
          ? { expectedSignerTabId: change.expectedSignerTabId }
          : {}),
        ...('nowMs' in change ? { nowMs: change.nowMs } : {}),
      }),
    ).rejects.toThrow(/correlation is invalid/u);
    expect(claim).not.toHaveBeenCalled();
  });

  it('rejects request, account, context, document, capability, and claim substitutions via the core', async () => {
    const exactRequest = await economicRequest();
    const changedAddressRequest = await economicRequest({ expectedAddress: otherSigner.address });
    const changedContextRequest = await economicRequest({
      context: requestContext({ marketplaceDocumentId: 'other-marketplace-document' }),
    });
    const staleCapabilityRequest = {
      ...exactRequest,
      body: { ...exactRequest.body, capability: OTHER_CAPABILITY },
    } as TrustedSignerRequest;
    const cases: Array<{
      session?: (
        value: AuthenticatedWalletSessionPrelaunchSnapshot,
      ) => AuthenticatedWalletSessionPrelaunchSnapshot;
      request?: TrustedSignerRequest;
      claimId?: string;
    }> = [
      {
        request: {
          ...exactRequest,
          body: { ...exactRequest.body, requestId: '33333333-3333-4333-8333-333333333333' },
        } as TrustedSignerRequest,
      },
      { request: changedAddressRequest },
      { request: changedContextRequest },
      {
        session: (value) => ({
          ...value,
          authenticatedDocument: {
            documentId: 'other-marketplace-document',
            documentEpoch: 'other-marketplace-document',
          },
        }),
      },
      { request: staleCapabilityRequest },
      { claimId: 'not-a-valid-claim' },
    ];

    for (const changed of cases) {
      const { persistence, sessions, session } = await activeWalletSession();
      await expect(
        claimAuthenticatedWalletPromptUse(
          sessions,
          promptInput(changed.session?.(session) ?? session, changed.request ?? exactRequest, {
            ...(changed.claimId === undefined ? {} : { claimId: changed.claimId }),
          }),
        ),
      ).rejects.toThrow();
      expect(persistence.values.get(SESSION_ID)).toMatchObject({ phase: 'active', revision: 1 });
    }
  });

  it.each([
    ['marketplace tab', { ...signerDocument, tabId: MARKETPLACE_TAB_ID }],
    ['marketplace document', { ...signerDocument, documentId: authenticatedDocument.documentId }],
    ['side-panel document', { ...signerDocument, documentId: SIDE_PANEL_DOCUMENT_ID }],
  ] as const)('rejects a signer document that aliases the %s', async (_label, aliasedDocument) => {
    const { persistence, sessions, session } = await activeWalletSession();
    await expect(
      claimAuthenticatedWalletPromptUse(
        sessions,
        promptInput(session, await economicRequest(), {
          signerDocument: aliasedDocument,
          expectedSignerTabId: aliasedDocument.tabId,
        }),
      ),
    ).rejects.toThrow();
    expect(persistence.values.get(SESSION_ID)).toMatchObject({ phase: 'active', revision: 1 });
  });

  it('allows only one concurrent helper claim and never replays the durable burn', async () => {
    const { persistence, sessions, session } = await activeWalletSession();
    const input = promptInput(session, await economicRequest());
    const results = await Promise.allSettled([
      claimAuthenticatedWalletPromptUse(sessions, input),
      claimAuthenticatedWalletPromptUse(sessions, input),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect(persistence.values.get(SESSION_ID)).toMatchObject({ phase: 'use_claimed', revision: 2 });
  });

  it('persists the wallet use before the runtime returns its one prompt-started ACK', async () => {
    const { persistence, sessions, session } = await activeWalletSession();
    const request = await economicRequest();
    let nowMs = REQUEST_ISSUED_AT_MS;
    let observedClaimId: string | null = null;
    const value = await trustedSignerHarness({
      request,
      now: () => nowMs,
      authorizePromptStarted: async (input) => {
        observedClaimId = input.claimId;
        const useClaim = await claimAuthenticatedWalletPromptUse(sessions, { session, ...input });
        const providerExpiresAtMs = Math.min(
          useClaim.record.transcript.sessionExpiresAtMs,
          input.request.body.expiresAtMs,
        );
        const committed = await input.commitPromptStarted({
          notBeforeMs: useClaim.persistedAtMs,
          expiresAtMs: providerExpiresAtMs,
        });
        return {
          promptStartedAtMs: committed.promptStartedAtMs,
          authorizedAtMs: nowMs,
          providerExpiresAtMs,
        };
      },
    });
    nowMs = PROMPT_STARTED_AT_MS;
    let releasePromptWrite!: () => void;
    let markPromptWriteEntered!: () => void;
    const promptWriteGate = new Promise<void>((resolve) => {
      releasePromptWrite = resolve;
    });
    const promptWriteEntered = new Promise<void>((resolve) => {
      markPromptWriteEntered = resolve;
    });
    value.storage.beforePromptStartedWrite = async () => {
      value.storage.beforePromptStartedWrite = null;
      markPromptWriteEntered();
      await promptWriteGate;
    };
    let responded = false;
    const pendingResponse = dispatch(value.event, value.prompt, value.sender).then((response) => {
      responded = true;
      return response;
    });

    await promptWriteEntered;
    expect(observedClaimId).toBe(CLAIM_ID);
    expect(persistence.values.get(SESSION_ID)).toMatchObject({ phase: 'use_claimed', revision: 2 });
    expect(storedCapability(value.storage)).toMatchObject({ phase: 'claimed', revision: 2 });
    expect(responded).toBe(false);

    releasePromptWrite();
    await expect(pendingResponse).resolves.toMatchObject({
      type: 'TRUSTED_SIGNER_PROMPT_STARTED_ACK',
      ok: true,
      claimId: CLAIM_ID,
      revision: 3,
      receipt: {
        promptStartedAtMs: PROMPT_STARTED_AT_MS,
        authorizedAtMs: PROMPT_STARTED_AT_MS,
        providerExpiresAtMs: request.body.expiresAtMs,
      },
    });
    expect(storedCapability(value.storage)).toMatchObject({
      phase: 'prompt_started',
      claimId: CLAIM_ID,
      revision: 3,
    });
  });

  it('suppresses the ACK but retains both burns when session expiry is reached during prompt persistence', async () => {
    const sessionExpiresAtMs = SESSION_ISSUED_AT_MS + 10_000;
    const { persistence, sessions, session } = await activeWalletSession(sessionExpiresAtMs);
    const request = await economicRequest({ expiresAtMs: sessionExpiresAtMs });
    let nowMs = REQUEST_ISSUED_AT_MS;
    const value = await trustedSignerHarness({
      request,
      now: () => nowMs,
      authorizePromptStarted: async (input) => {
        const useClaim = await claimAuthenticatedWalletPromptUse(sessions, { session, ...input });
        const providerExpiresAtMs = useClaim.record.transcript.sessionExpiresAtMs;
        const committed = await input.commitPromptStarted({
          notBeforeMs: useClaim.persistedAtMs,
          expiresAtMs: providerExpiresAtMs,
        });
        return {
          promptStartedAtMs: committed.promptStartedAtMs,
          authorizedAtMs: nowMs,
          providerExpiresAtMs,
        };
      },
    });
    nowMs = PROMPT_STARTED_AT_MS;
    value.storage.beforePromptStartedWrite = async () => {
      nowMs = sessionExpiresAtMs;
    };

    await expect(dispatch(value.event, value.prompt, value.sender)).resolves.toMatchObject({
      type: 'TRUSTED_SIGNER_ERROR',
      ok: false,
      code: 'TRANSITION_REJECTED',
    });
    expect(persistence.values.get(SESSION_ID)).toMatchObject({ phase: 'use_claimed', revision: 2 });
    expect(storedCapability(value.storage)).toMatchObject({
      phase: 'prompt_started',
      revision: 3,
      promptStartedAtMs: PROMPT_STARTED_AT_MS,
    });
  });

  it('carries the session post-write clock floor through a later transport clock rollback', async () => {
    let walletNowMs = PROMPT_STARTED_AT_MS;
    const { persistence, sessions, session } = await activeWalletSession(
      SESSION_EXPIRES_AT_MS,
      () => walletNowMs,
    );
    const persistedAtMs = PROMPT_STARTED_AT_MS + 10;
    persistence.afterWrite = (record) => {
      if (record.phase === 'use_claimed') walletNowMs = persistedAtMs;
    };
    const request = await economicRequest();
    let transportNowMs = REQUEST_ISSUED_AT_MS;
    let observedPersistedAtMs: number | null = null;
    const value = await trustedSignerHarness({
      request,
      now: () => transportNowMs,
      authorizePromptStarted: async (input) => {
        const authorization = await claimAuthenticatedWalletPromptUse(sessions, {
          session,
          ...input,
        });
        observedPersistedAtMs = authorization.persistedAtMs;
        // Remains after the inbound timestamp but rolls behind the durable
        // session write's immediately-after-persistence observation.
        transportNowMs = authorization.persistedAtMs - 1;
        const providerExpiresAtMs = input.request.body.expiresAtMs;
        const committed = await input.commitPromptStarted({
          notBeforeMs: authorization.persistedAtMs,
          expiresAtMs: providerExpiresAtMs,
        });
        return {
          promptStartedAtMs: committed.promptStartedAtMs,
          authorizedAtMs: authorization.persistedAtMs,
          providerExpiresAtMs,
        };
      },
    });
    transportNowMs = PROMPT_STARTED_AT_MS;

    await expect(dispatch(value.event, value.prompt, value.sender)).resolves.toMatchObject({
      type: 'TRUSTED_SIGNER_ERROR',
      ok: false,
      code: 'TRANSITION_REJECTED',
    });
    expect(observedPersistedAtMs).toBe(persistedAtMs);
    expect(persistence.values.get(SESSION_ID)).toMatchObject({ phase: 'use_claimed', revision: 2 });
    expect(storedCapability(value.storage)).toMatchObject({ phase: 'claimed', revision: 2 });
  });

  it('keeps the wallet burn and claimed capability when transport expires after authorization', async () => {
    const { persistence, sessions, session } = await activeWalletSession();
    const request = await economicRequest();
    let nowMs = REQUEST_ISSUED_AT_MS;
    const provider = vi.fn();
    const value = await trustedSignerHarness({
      request,
      now: () => nowMs,
      authorizePromptStarted: async (input) => {
        const useClaim = await claimAuthenticatedWalletPromptUse(sessions, {
          session,
          ...input,
        });
        nowMs = request.body.expiresAtMs;
        const providerExpiresAtMs = Math.min(
          useClaim.record.transcript.sessionExpiresAtMs,
          input.request.body.expiresAtMs,
        );
        const committed = await input.commitPromptStarted({
          notBeforeMs: useClaim.persistedAtMs,
          expiresAtMs: providerExpiresAtMs,
        });
        return {
          promptStartedAtMs: committed.promptStartedAtMs,
          authorizedAtMs: nowMs,
          providerExpiresAtMs,
        };
      },
    });
    nowMs = PROMPT_STARTED_AT_MS;

    await expect(dispatch(value.event, value.prompt, value.sender)).resolves.toMatchObject({
      type: 'TRUSTED_SIGNER_ERROR',
      ok: false,
      code: 'TRANSITION_REJECTED',
    });
    expect(persistence.values.get(SESSION_ID)).toMatchObject({ phase: 'use_claimed', revision: 2 });
    expect(storedCapability(value.storage)).toMatchObject({ phase: 'claimed', revision: 2 });
    expect(provider).not.toHaveBeenCalled();
  });

  it('keeps the wallet burn and claimed capability when prompt persistence fails', async () => {
    const { persistence, sessions, session } = await activeWalletSession();
    const request = await economicRequest();
    let nowMs = REQUEST_ISSUED_AT_MS;
    const provider = vi.fn();
    const value = await trustedSignerHarness({
      request,
      now: () => nowMs,
      authorizePromptStarted: async (input) => {
        const useClaim = await claimAuthenticatedWalletPromptUse(sessions, {
          session,
          ...input,
        });
        const providerExpiresAtMs = Math.min(
          useClaim.record.transcript.sessionExpiresAtMs,
          input.request.body.expiresAtMs,
        );
        const committed = await input.commitPromptStarted({
          notBeforeMs: useClaim.persistedAtMs,
          expiresAtMs: providerExpiresAtMs,
        });
        return {
          promptStartedAtMs: committed.promptStartedAtMs,
          authorizedAtMs: nowMs,
          providerExpiresAtMs,
        };
      },
    });
    nowMs = PROMPT_STARTED_AT_MS;
    value.storage.failPromptStartedWrite = true;

    await expect(dispatch(value.event, value.prompt, value.sender)).resolves.toMatchObject({
      type: 'TRUSTED_SIGNER_ERROR',
      ok: false,
      code: 'PERSISTENCE_FAILED',
    });
    expect(persistence.values.get(SESSION_ID)).toMatchObject({ phase: 'use_claimed', revision: 2 });
    expect(storedCapability(value.storage)).toMatchObject({ phase: 'claimed', revision: 2 });
    value.storage.failPromptStartedWrite = false;
    const recreatedSessions = walletSessions(persistence);
    const restartedEvent = new ExternalMessageEvent();
    const restarted = installTrustedSignerRuntime({
      configuredSignerOrigin: SIGNER_ORIGIN,
      extensionId: EXTENSION_ID,
      storageSession: value.storage,
      onMessageExternal: restartedEvent,
      authorizePromptStarted: async (input) => {
        const useClaim = await claimAuthenticatedWalletPromptUse(recreatedSessions, {
          session,
          ...input,
        });
        const providerExpiresAtMs = Math.min(
          useClaim.record.transcript.sessionExpiresAtMs,
          input.request.body.expiresAtMs,
        );
        const committed = await input.commitPromptStarted({
          notBeforeMs: useClaim.persistedAtMs,
          expiresAtMs: providerExpiresAtMs,
        });
        return {
          promptStartedAtMs: committed.promptStartedAtMs,
          authorizedAtMs: nowMs,
          providerExpiresAtMs,
        };
      },
      now: () => nowMs,
      createClaimId: () => CLAIM_ID,
    });
    if (restarted === null) throw new Error('Expected restarted trusted signer runtime');
    await restarted.ready();
    await expect(dispatch(restartedEvent, value.prompt, value.sender)).resolves.toMatchObject({
      type: 'TRUSTED_SIGNER_ERROR',
      ok: false,
      code: 'TRANSITION_REJECTED',
    });
    expect(storedCapability(value.storage)).toMatchObject({ phase: 'claimed', revision: 2 });
    expect(provider).not.toHaveBeenCalled();
  });
});
