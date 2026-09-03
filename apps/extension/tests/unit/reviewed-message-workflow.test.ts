import { base64ToBytes, bytesToBase64, bytesToHex, encodeBase58, sha256 } from '@desk/domain';
import {
  createTrustedSignerRequest,
  TRUSTED_SIGNER_PATH,
  TRUSTED_SIGNER_PROTOCOL,
  TRUSTED_SIGNER_PROTOCOL_VERSION,
  type TrustedSignerRequest,
  type TrustedSignerResult,
} from '@desk/wallet-transport';
import { PublicKey } from '@solana/web3.js';
import { describe, expect, it, vi } from 'vitest';

import { validateReviewedApiIntentSigningCommand } from '../../src/bridge/reviewed-message-signing';
import type { AuthenticatedDocumentBinding } from '../../src/bridge/authenticated-document';
import type { AuthenticatedWalletSessionPrelaunchSnapshot } from '../../src/bridge/authenticated-wallet-session';
import {
  markTrustedSignerCancelledPendingAck,
  markTrustedSignerConsumedPendingAck,
} from '../../src/bridge/trusted-signer-handoff';
import { TrustedSignerTerminalOutcomeUnavailableError } from '../../src/bridge/trusted-signer-runtime';
import {
  ReviewedMessageSigningCoordinator,
  ReviewedMessageWorkflowStore,
  createReviewedMessagePromptPrelaunchClaim,
  createReviewedMessageWorkflowRecord,
  parseReviewedMessageWorkflowRecord,
  reviewedMessageSigningId,
  updateReviewedMessageWorkflowRecord,
  type ReviewedMessageTrustedSignerController,
  type ReviewedMessageWorkflowStorage,
} from '../../src/transactions/reviewed-message-workflow';

const NOW_MS = 1_800_000_000_000;
const key = (byte: number) => new PublicKey(new Uint8Array(32).fill(byte)).toBase58();
const DOCUMENT_A = {
  documentId: 'document-a',
  documentEpoch: 'document-a',
} as const;
const DOCUMENT_B = {
  documentId: 'document-b',
  documentEpoch: 'document-b',
} as const;
const SIGNER_ORIGIN = 'https://signer.desk.example';
const EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop';
const CAPABILITY = 'A'.repeat(43);
const commitPromptStarted = async (): Promise<void> => undefined;

class MemoryStorage implements ReviewedMessageWorkflowStorage {
  readonly values = new Map<string, unknown>();
  readonly writes: Readonly<Record<string, unknown>>[] = [];
  failNextRemove = false;
  failAfterSetNumber: number | null = null;
  afterGet: (() => void) | null = null;

  async get(keyName: string): Promise<Record<string, unknown>> {
    const result = this.values.has(keyName)
      ? { [keyName]: structuredClone(this.values.get(keyName)) }
      : {};
    this.afterGet?.();
    return result;
  }

  async getAll(): Promise<Record<string, unknown>> {
    return Object.fromEntries(
      [...this.values.entries()].map(([keyName, value]) => [keyName, structuredClone(value)]),
    );
  }

  async set(items: Record<string, unknown>): Promise<void> {
    this.writes.push(structuredClone(items));
    for (const [keyName, value] of Object.entries(items)) {
      this.values.set(keyName, structuredClone(value));
    }
    if (this.writes.length === this.failAfterSetNumber) {
      throw new Error('simulated ambiguous storage write');
    }
  }

  async remove(keyName: string): Promise<void> {
    if (this.failNextRemove) {
      this.failNextRemove = false;
      throw new Error('simulated durable remove failure');
    }
    this.values.delete(keyName);
  }

  onlyEntry(): [string, Record<string, unknown>] {
    const entry = [...this.values.entries()][0];
    if (!entry) throw new Error('missing message workflow');
    return [entry[0], entry[1] as Record<string, unknown>];
  }
}

type StartHandoffInput = Parameters<ReviewedMessageTrustedSignerController['start']>[0];
type RecoverHandoffInput = Parameters<ReviewedMessageTrustedSignerController['recoverOutcome']>[0];
type AckConsumedInput = Parameters<
  ReviewedMessageTrustedSignerController['acknowledgeDurablyConsumed']
>[0];
type AckCancelledInput = Parameters<
  ReviewedMessageTrustedSignerController['acknowledgeDurablyCancelled']
>[0];

class FakeReviewedMessageTrustedSignerController implements ReviewedMessageTrustedSignerController {
  terminal:
    | Readonly<{ status: 'completed'; result: TrustedSignerResult }>
    | Readonly<{
        status: 'cancelled';
        cancellation: Readonly<{
          reason: 'USER_REJECTED' | 'WALLET_UNAVAILABLE' | 'WALLET_ERROR';
          cancelledAtMs: number;
          promptStarted: boolean;
        }>;
      }>
    | Readonly<{ status: 'unavailable' }>
    | Readonly<{ status: 'nonterminal' }>;
  failNextAck = false;
  failStartAt: 'before_persist' | 'after_issued' | null = null;
  ignoreRequestExpiryCeiling = false;
  startCalls = 0;
  navigationCalls = 0;
  recoverCalls = 0;
  consumedAckCalls = 0;
  cancelledAckCalls = 0;
  lastRequest: TrustedSignerRequest | null = null;

  constructor(terminal: FakeReviewedMessageTrustedSignerController['terminal']) {
    this.terminal = terminal;
  }

  async start(input: StartHandoffInput) {
    this.startCalls += 1;
    if (this.failStartAt === 'before_persist') throw new Error('failed before persistence');
    if (input.operation.operation !== 'signMessage') throw new Error('Expected signMessage');
    const request = await createTrustedSignerRequest({
      protocol: TRUSTED_SIGNER_PROTOCOL,
      version: TRUSTED_SIGNER_PROTOCOL_VERSION,
      requestId: input.requestId,
      capability: CAPABILITY,
      issuedAtMs: NOW_MS,
      expiresAtMs: this.ignoreRequestExpiryCeiling
        ? NOW_MS + 60_000
        : Math.min(
            input.requestExpiresAtMs ?? input.resourceExpiresAtMs,
            input.resourceExpiresAtMs,
            NOW_MS + 60_000,
          ),
      recoveryExpiresAtMs: input.resourceExpiresAtMs,
      context: {
        ...input.context,
        extensionId: EXTENSION_ID,
        signerOrigin: SIGNER_ORIGIN,
        signerPath: TRUSTED_SIGNER_PATH,
      },
      operation: 'signMessage',
      expectedAddress: input.operation.expectedAddress,
      reviewAction: input.operation.reviewAction,
      messageBase64: input.operation.messageBase64,
      payloadDigestHex: bytesToHex(await sha256(base64ToBytes(input.operation.messageBase64))),
    });
    this.lastRequest = request;
    if (request.body.operation !== 'signMessage') throw new Error('Expected message request');
    const issued = {
      version: 1 as const,
      phase: 'issued' as const,
      requestId: request.body.requestId,
      requestDigestHex: request.requestDigestHex,
      operation: request.body.operation,
      expectedAddress: request.body.expectedAddress,
      payloadDigestHex: request.body.payloadDigestHex,
      expectedSignerTabId: 19,
      issuedAtMs: request.body.issuedAtMs,
      expiresAtMs: request.body.expiresAtMs,
      recoveryExpiresAtMs: request.body.recoveryExpiresAtMs,
    };
    const issuedReceipt = await input.persistOuterCorrelation(issued, {
      notBeforeMs: NOW_MS,
      expiresAtMs: request.body.expiresAtMs,
    });
    if (this.failStartAt === 'after_issued') throw new Error('failed after issuance');
    const correlation = {
      ...issued,
      phase: 'launch_attempted' as const,
      launchAttemptedAtMs: issuedReceipt.persistedAtMs,
    };
    const markerReceipt = await input.persistLaunchAttempted(correlation, {
      notBeforeMs: correlation.launchAttemptedAtMs,
      expiresAtMs: request.body.expiresAtMs,
    });
    await input.assertBeforeLaunch(correlation, request, {
      notBeforeMs: markerReceipt.persistedAtMs,
      expiresAtMs: request.body.expiresAtMs,
    });
    this.navigationCalls += 1;
    return { correlation };
  }

  async recoverOutcome(input: RecoverHandoffInput) {
    this.recoverCalls += 1;
    if (this.terminal.status === 'unavailable') {
      throw new TrustedSignerTerminalOutcomeUnavailableError();
    }
    if (this.terminal.status === 'nonterminal') {
      throw new Error('Exact trusted signer session record is not terminal');
    }
    if (this.terminal.status === 'completed') {
      return {
        status: 'completed' as const,
        correlation: input.correlation as never,
        result: this.terminal.result,
      };
    }
    return {
      status: 'cancelled' as const,
      correlation: input.correlation as never,
      cancellation: this.terminal.cancellation,
    };
  }

  async acknowledgeDurablyConsumed(input: AckConsumedInput) {
    this.consumedAckCalls += 1;
    await input.confirmDurablyConsumed(input.correlation as never, input.expectedResult as never);
    if (this.failNextAck) {
      this.failNextAck = false;
      throw new Error('simulated completion ACK crash');
    }
    return { status: 'acknowledged' as const, result: input.expectedResult as TrustedSignerResult };
  }

  async acknowledgeDurablyCancelled(input: AckCancelledInput) {
    this.cancelledAckCalls += 1;
    await input.confirmDurablyCancelled(input.correlation as never, input.cancellation);
    if (this.failNextAck) {
      this.failNextAck = false;
      throw new Error('simulated cancellation ACK crash');
    }
    return { status: 'acknowledged' as const, cancellation: input.cancellation };
  }
}

async function fixture() {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const address = new PublicKey(
    new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)),
  ).toBase58();
  const command = {
    type: 'SIGN_REVIEWED_API_INTENT' as const,
    tabId: 7,
    origin: 'https://collectorcrypt.com' as const,
    routeKey: 'https://collectorcrypt.com/assets/solana/example',
    targetMint: key(4),
    address,
    chain: 'solana:localnet' as const,
    intent: {
      intentVersion: 1 as const,
      action: 'asset_preference' as const,
      chain: 'solana' as const,
      clusterGenesisHash: key(1),
      programId: key(2),
      signer: address,
      mint: key(4),
      acceptingOffers: true,
      issuedAtUnix: String(NOW_MS / 1_000),
      expiresAtUnix: String(NOW_MS / 1_000 + 300),
      nonce: '7de4ba54-d1c8-4df3-9e3d-6b3047160f72',
    },
    timeoutMs: 60_000,
  };
  const validated = await validateReviewedApiIntentSigningCommand(command, BigInt(NOW_MS / 1_000));
  const signingId = reviewedMessageSigningId(command, validated);
  const response = async () => ({
    address,
    signedMessageBase64: validated.messageBase64,
    signatureBase64: bytesToBase64(
      new Uint8Array(
        await crypto.subtle.sign(
          { name: 'Ed25519' },
          pair.privateKey,
          Uint8Array.from(validated.message),
        ),
      ),
    ),
  });
  return { address, command, validated, signingId, response };
}

function walletSessionFor(
  data: Awaited<ReturnType<typeof fixture>>,
  authenticatedDocument: AuthenticatedDocumentBinding = DOCUMENT_A,
  overrides: Partial<AuthenticatedWalletSessionPrelaunchSnapshot> = {},
): AuthenticatedWalletSessionPrelaunchSnapshot {
  return {
    confirmationId: '11111111-1111-4111-8111-111111111111',
    revision: 1,
    address: data.address,
    sidePanelDocumentId: 'side-panel-document',
    binding: {
      tabId: data.command.tabId,
      origin: data.command.origin,
      routeKey: data.command.routeKey,
      targetMint: data.command.targetMint,
      chain: data.command.chain,
    },
    authenticatedDocument,
    prelaunchVerifiedAtMs: NOW_MS,
    sessionExpiresAtMs: NOW_MS + 15 * 60_000,
    ...overrides,
  };
}

function setup(
  trustedSignerController: ReviewedMessageTrustedSignerController | null = null,
  configuration: { signerOrigin?: string; extensionId?: string; now?: () => number } = {},
) {
  const storage = new MemoryStorage();
  const now = configuration.now ?? (() => NOW_MS);
  const store = new ReviewedMessageWorkflowStore(storage, now);
  const coordinator = new ReviewedMessageSigningCoordinator(
    store,
    now,
    trustedSignerController === null
      ? null
      : {
          controller: trustedSignerController,
          signerOrigin: configuration.signerOrigin ?? SIGNER_ORIGIN,
          extensionId: configuration.extensionId ?? EXTENSION_ID,
        },
  );
  return { storage, store, coordinator };
}

async function persistReviewedMessageTrustedSignerHandoff(input: {
  value: ReturnType<typeof setup>;
  data: Awaited<ReturnType<typeof fixture>>;
  signingId: string;
  requestId: string;
  requestDigestHex: string;
  phase: 'issued' | 'launch_attempted';
}) {
  const created = await createReviewedMessageWorkflowRecord({
    signingId: input.signingId,
    command: input.data.command,
    authenticatedDocument: DOCUMENT_A,
    validated: input.data.validated,
    expiresAtMs: NOW_MS + 300_000,
    nowMs: NOW_MS,
  });
  await input.value.store.create(created);
  const claimed = await updateReviewedMessageWorkflowRecord(
    created,
    {
      promptClaim: createReviewedMessagePromptPrelaunchClaim({
        record: created,
        requestId: input.requestId,
        requestedAtMs: NOW_MS,
        walletSession: walletSessionFor(input.data),
      }),
    },
    NOW_MS,
  );
  await input.value.store.replace(created, claimed);
  const issued = await updateReviewedMessageWorkflowRecord(
    claimed,
    {
      trustedSignerHandoff: {
        version: 1,
        phase: 'issued',
        requestId: input.requestId,
        requestDigestHex: input.requestDigestHex,
        operation: 'signMessage',
        expectedAddress: input.data.address,
        payloadDigestHex: claimed.messageDigest,
        expectedSignerTabId: 19,
        issuedAtMs: NOW_MS,
        expiresAtMs: NOW_MS + 60_000,
        recoveryExpiresAtMs: claimed.expiresAtMs,
      },
    },
    NOW_MS,
  );
  await input.value.store.replace(claimed, issued);
  if (input.phase === 'issued') return issued;
  const launched = await updateReviewedMessageWorkflowRecord(
    issued,
    {
      trustedSignerHandoff: {
        ...issued.trustedSignerHandoff!,
        phase: 'launch_attempted',
        launchAttemptedAtMs: NOW_MS,
      },
    },
    NOW_MS,
  );
  await input.value.store.replace(issued, launched);
  return launched;
}

describe('persisted reviewed-message prompt workflow', () => {
  it('persists only an exact minimal wallet-session reference and makes it immutable', async () => {
    const value = setup();
    const data = await fixture();
    const created = await createReviewedMessageWorkflowRecord({
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
      nowMs: NOW_MS,
    });
    await value.store.create(created);
    const requestId = '82e6069c-6a1d-42b8-bc5d-03c02cdff076';
    const session = walletSessionFor(data);
    await expect(
      updateReviewedMessageWorkflowRecord(
        created,
        { promptClaim: { requestId, requestedAtMs: NOW_MS } as never },
        NOW_MS,
      ),
    ).rejects.toThrow();
    const promptClaim = createReviewedMessagePromptPrelaunchClaim({
      record: created,
      requestId,
      requestedAtMs: NOW_MS,
      walletSession: session,
    });
    expect(promptClaim).toEqual({
      phase: 'prelaunch',
      requestId,
      requestedAtMs: NOW_MS,
      walletSession: {
        confirmationId: session.confirmationId,
        revision: 1,
        sidePanelDocumentId: session.sidePanelDocumentId,
        prelaunchVerifiedAtMs: session.prelaunchVerifiedAtMs,
        sessionExpiresAtMs: session.sessionExpiresAtMs,
      },
    });
    const serializedClaim = JSON.stringify(promptClaim);
    expect(serializedClaim).not.toContain(data.address);
    expect(serializedClaim).not.toContain(data.command.routeKey);
    expect(serializedClaim).not.toContain(DOCUMENT_A.documentId);
    expect(serializedClaim).not.toContain('nonceBase64');
    expect(serializedClaim).not.toContain('signatureBase64');
    expect(serializedClaim).not.toContain('capability');
    expect(serializedClaim).not.toContain('claimId');

    const claimed = await updateReviewedMessageWorkflowRecord(created, { promptClaim }, NOW_MS);
    expect(claimed.version).toBe(4);
    await value.store.replace(created, claimed);
    const publicInterrupted = await value.store.listInterrupted();
    expect(JSON.stringify(publicInterrupted)).not.toContain(session.confirmationId);
    expect(JSON.stringify(publicInterrupted)).not.toContain(session.sidePanelDocumentId);
    const [keyName, raw] = value.storage.onlyEntry();
    expect(keyName).toBe(`desk:reviewed-message:v4:${data.signingId}`);

    value.storage.values.set(keyName, {
      ...raw,
      promptClaim: {
        ...(raw.promptClaim as Record<string, unknown>),
        walletSession: {
          ...((raw.promptClaim as { walletSession: Record<string, unknown> }).walletSession ?? {}),
          confirmationId: '33333333-3333-4333-8333-333333333333',
        },
      },
    });
    await expect(value.store.get(data.signingId)).rejects.toMatchObject({
      code: 'MESSAGE_WORKFLOW_TAMPERED',
    });

    value.storage.values.set(keyName, {
      ...structuredClone(claimed),
      promptClaim: {
        ...structuredClone(claimed.promptClaim),
        walletSession: {
          ...structuredClone(claimed.promptClaim!.walletSession),
          capability: CAPABILITY,
        },
      },
    });
    await expect(value.store.get(data.signingId)).rejects.toThrow();

    value.storage.values.set(keyName, structuredClone(claimed));
    const replacementClaim = createReviewedMessagePromptPrelaunchClaim({
      record: claimed,
      requestId,
      requestedAtMs: NOW_MS,
      walletSession: walletSessionFor(data, DOCUMENT_A, {
        confirmationId: '44444444-4444-4444-8444-444444444444',
      }),
    });
    const replaced = await updateReviewedMessageWorkflowRecord(
      claimed,
      { promptClaim: replacementClaim },
      NOW_MS,
    );
    await expect(value.store.replace(claimed, replaced)).rejects.toMatchObject({
      code: 'MESSAGE_WORKFLOW_CHANGED',
    });
  });

  it('requires one exact nonexpired wallet session before either message prompt path', async () => {
    const data = await fixture();
    const invalidSessions = [
      walletSessionFor(data, DOCUMENT_A, { address: key(99) }),
      walletSessionFor(data, DOCUMENT_A, {
        binding: { ...walletSessionFor(data).binding, tabId: data.command.tabId + 1 },
      }),
      walletSessionFor(data, DOCUMENT_B),
      walletSessionFor(data, DOCUMENT_A, { sessionExpiresAtMs: NOW_MS }),
    ];

    for (const walletSession of invalidSessions) {
      const direct = setup();
      const requestSignature = vi.fn(data.response);
      await expect(
        direct.coordinator.sign({
          signingId: data.signingId,
          command: data.command,
          authenticatedDocument: DOCUMENT_A,
          validated: data.validated,
          expiresAtMs: NOW_MS + 300_000,
          walletSession,
          requestSignature,
          assertExecutionContext: async () => undefined,
          assertPostPrompt: async () => data.validated,
        }),
      ).rejects.toThrow(/wallet session reference is invalid/i);
      expect(requestSignature).not.toHaveBeenCalled();
      await expect(direct.store.get(data.signingId)).resolves.toMatchObject({ promptClaim: null });

      const controller = new FakeReviewedMessageTrustedSignerController({
        status: 'unavailable',
      });
      const trusted = setup(controller);
      await expect(
        trusted.coordinator.launchTrustedSigner({
          signingId: data.signingId,
          command: data.command,
          authenticatedDocument: DOCUMENT_A,
          validated: data.validated,
          expiresAtMs: NOW_MS + 300_000,
          walletSession,
          assertLaunchContext: async () => undefined,
        }),
      ).rejects.toThrow(/wallet session reference is invalid/i);
      expect(controller.startCalls).toBe(0);
      await expect(trusted.store.get(data.signingId)).resolves.toBeNull();
    }
  });

  it('reuses the prevalidated prompt time when storage advances the clock before first create', async () => {
    const data = await fixture();
    const controller = new FakeReviewedMessageTrustedSignerController({ status: 'nonterminal' });
    let currentNowMs = NOW_MS;
    const value = setup(controller, { now: () => currentNowMs });
    value.storage.afterGet = () => {
      currentNowMs = NOW_MS + 1;
    };

    await expect(
      value.coordinator.launchTrustedSigner({
        signingId: data.signingId,
        command: data.command,
        authenticatedDocument: DOCUMENT_A,
        validated: data.validated,
        expiresAtMs: NOW_MS + 300_000,
        walletSession: walletSessionFor(data),
        assertLaunchContext: async () => undefined,
      }),
    ).resolves.toEqual({ status: 'launched' });

    const record = await value.store.get(data.signingId);
    expect(record).toMatchObject({
      createdAtMs: NOW_MS,
      promptClaim: { requestedAtMs: NOW_MS },
      trustedSignerHandoff: { phase: 'launch_attempted' },
    });
    expect(controller.startCalls).toBe(1);
  });

  it('atomically creates a first trusted workflow with its recoverable prompt claim', async () => {
    const data = await fixture();
    const controller = new FakeReviewedMessageTrustedSignerController({ status: 'nonterminal' });
    const value = setup(controller);
    value.storage.failAfterSetNumber = 1;

    await expect(
      value.coordinator.launchTrustedSigner({
        signingId: data.signingId,
        command: data.command,
        authenticatedDocument: DOCUMENT_A,
        validated: data.validated,
        expiresAtMs: NOW_MS + 300_000,
        walletSession: walletSessionFor(data),
        assertLaunchContext: async () => undefined,
      }),
    ).rejects.toThrow(/ambiguous storage write/i);

    expect(controller.startCalls).toBe(0);
    expect(value.storage.writes).toHaveLength(1);
    await expect(value.store.get(data.signingId)).resolves.toMatchObject({
      revision: 1,
      promptClaim: { phase: 'prelaunch', requestedAtMs: NOW_MS },
      trustedSignerHandoff: null,
    });
    await expect(value.store.listInterrupted()).resolves.toEqual([
      expect.objectContaining({
        signingId: data.signingId,
        requestedAtMs: NOW_MS,
        trustedSignerHandoffPhase: null,
      }),
    ]);
  });

  it('rejects a prompt claim whose request predates its persisted prelaunch verification', async () => {
    const data = await fixture();
    const created = await createReviewedMessageWorkflowRecord({
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
      nowMs: NOW_MS,
    });

    await expect(
      updateReviewedMessageWorkflowRecord(
        created,
        {
          promptClaim: {
            phase: 'prelaunch',
            requestId: '72e6069c-6a1d-42b8-bc5d-03c02cdff076',
            requestedAtMs: NOW_MS,
            walletSession: {
              confirmationId: walletSessionFor(data).confirmationId,
              revision: 1,
              sidePanelDocumentId: walletSessionFor(data).sidePanelDocumentId,
              prelaunchVerifiedAtMs: NOW_MS + 1,
              sessionExpiresAtMs: NOW_MS + 60_000,
            },
          },
        },
        NOW_MS + 1,
      ),
    ).rejects.toMatchObject({ code: 'MESSAGE_WORKFLOW_TAMPERED' });
  });

  it('persists a nonsecret signer launch through atomic completion and ACK cleanup', async () => {
    const value = setup();
    const data = await fixture();
    const created = await createReviewedMessageWorkflowRecord({
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
      nowMs: NOW_MS,
    });
    await value.store.create(created);
    const requestId = '92e6069c-6a1d-42b8-bc5d-03c02cdff076';
    const claimed = await updateReviewedMessageWorkflowRecord(
      created,
      {
        promptClaim: createReviewedMessagePromptPrelaunchClaim({
          record: created,
          requestId,
          requestedAtMs: NOW_MS,
          walletSession: walletSessionFor(data),
        }),
      },
      NOW_MS,
    );
    await value.store.replace(created, claimed);
    const issuedCorrelation = {
      version: 1 as const,
      phase: 'issued' as const,
      requestId,
      requestDigestHex: 'ab'.repeat(32),
      operation: 'signMessage' as const,
      expectedAddress: data.address,
      payloadDigestHex: claimed.messageDigest,
      expectedSignerTabId: 19,
      issuedAtMs: NOW_MS,
      expiresAtMs: NOW_MS + 60_000,
      recoveryExpiresAtMs: claimed.expiresAtMs,
    };
    const issued = await updateReviewedMessageWorkflowRecord(
      claimed,
      { trustedSignerHandoff: issuedCorrelation },
      NOW_MS,
    );
    await value.store.replace(claimed, issued);
    const launchedCorrelation = {
      ...issuedCorrelation,
      phase: 'launch_attempted' as const,
      launchAttemptedAtMs: NOW_MS + 1,
    };
    const launched = await updateReviewedMessageWorkflowRecord(
      issued,
      { trustedSignerHandoff: launchedCorrelation },
      NOW_MS + 1,
    );
    const staleLaunch = await updateReviewedMessageWorkflowRecord(
      issued,
      {
        trustedSignerHandoff: { ...launchedCorrelation, launchAttemptedAtMs: NOW_MS + 2 },
      },
      NOW_MS + 2,
    );
    const response = await data.response();
    const completion = {
      ...response,
      signatureBase58: encodeBase58(base64ToBytes(response.signatureBase64)),
      completedAtMs: NOW_MS + 3,
    };
    const skippedLaunch = await updateReviewedMessageWorkflowRecord(
      issued,
      {
        promptClaim: null,
        completion,
        trustedSignerHandoff: markTrustedSignerConsumedPendingAck(launchedCorrelation, NOW_MS + 3),
      },
      NOW_MS + 3,
    );
    await expect(value.store.replace(issued, skippedLaunch)).rejects.toMatchObject({
      code: 'MESSAGE_WORKFLOW_CHANGED',
    });
    await value.store.replace(issued, launched);
    await expect(value.store.replace(issued, staleLaunch)).rejects.toMatchObject({
      code: 'MESSAGE_WORKFLOW_CHANGED',
    });
    const interrupted = await value.store.listInterrupted();
    expect(interrupted).toEqual([
      expect.objectContaining({ trustedSignerHandoffPhase: 'launch_attempted' }),
    ]);
    expect(JSON.stringify(interrupted)).not.toContain(requestId);
    expect(JSON.stringify(interrupted)).not.toContain(launchedCorrelation.requestDigestHex);
    expect(JSON.stringify(interrupted)).not.toContain('expectedSignerTabId');

    await expect(
      updateReviewedMessageWorkflowRecord(launched, { promptClaim: null, completion }, NOW_MS + 3),
    ).rejects.toMatchObject({ code: 'MESSAGE_WORKFLOW_TAMPERED' });
    const consumedCorrelation = markTrustedSignerConsumedPendingAck(
      launchedCorrelation,
      NOW_MS + 3,
    );
    const completed = await updateReviewedMessageWorkflowRecord(
      launched,
      {
        promptClaim: null,
        completion,
        trustedSignerHandoff: consumedCorrelation,
      },
      NOW_MS + 3,
    );
    await value.store.replace(launched, completed);
    const serialized = JSON.stringify(value.storage.onlyEntry()[1]);
    expect(serialized).not.toContain('capability');
    expect(serialized).not.toContain('claimId');
    expect(completed.trustedSignerHandoff).toMatchObject({
      phase: 'consumed_pending_ack',
      requestId,
    });
    const pendingAck = await value.store.listInterrupted();
    expect(pendingAck).toEqual([
      expect.objectContaining({ trustedSignerHandoffPhase: 'consumed_pending_ack' }),
    ]);
    expect(JSON.stringify(pendingAck)).not.toContain(requestId);
    expect(JSON.stringify(pendingAck)).not.toContain(consumedCorrelation.requestDigestHex);

    const acknowledged = await updateReviewedMessageWorkflowRecord(
      completed,
      { trustedSignerHandoff: null },
      NOW_MS + 4,
    );
    await value.store.replace(completed, acknowledged);
    await expect(value.store.get(data.signingId)).resolves.toMatchObject({
      trustedSignerHandoff: null,
      completion,
    });
  });

  it('durably marks exact cancellation and never turns it into a new prompt', async () => {
    const value = setup();
    const data = await fixture();
    const created = await createReviewedMessageWorkflowRecord({
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
      nowMs: NOW_MS,
    });
    await value.store.create(created);
    const requestId = '92e6069c-6a1d-42b8-bc5d-03c02cdff076';
    const claimed = await updateReviewedMessageWorkflowRecord(
      created,
      {
        promptClaim: createReviewedMessagePromptPrelaunchClaim({
          record: created,
          requestId,
          requestedAtMs: NOW_MS,
          walletSession: walletSessionFor(data),
        }),
      },
      NOW_MS,
    );
    await value.store.replace(created, claimed);
    const issuedCorrelation = {
      version: 1 as const,
      phase: 'issued' as const,
      requestId,
      requestDigestHex: 'ab'.repeat(32),
      operation: 'signMessage' as const,
      expectedAddress: data.address,
      payloadDigestHex: claimed.messageDigest,
      expectedSignerTabId: 19,
      issuedAtMs: NOW_MS,
      expiresAtMs: NOW_MS + 60_000,
      recoveryExpiresAtMs: claimed.expiresAtMs,
    };
    const issued = await updateReviewedMessageWorkflowRecord(
      claimed,
      { trustedSignerHandoff: issuedCorrelation },
      NOW_MS,
    );
    await value.store.replace(claimed, issued);
    const launchedCorrelation = {
      ...issuedCorrelation,
      phase: 'launch_attempted' as const,
      launchAttemptedAtMs: NOW_MS + 1,
    };
    const launched = await updateReviewedMessageWorkflowRecord(
      issued,
      { trustedSignerHandoff: launchedCorrelation },
      NOW_MS + 1,
    );
    await value.store.replace(issued, launched);
    const cancelledCorrelation = markTrustedSignerCancelledPendingAck(launchedCorrelation, {
      reason: 'USER_REJECTED',
      cancelledAtMs: NOW_MS + 2,
      promptStarted: true,
    });
    await expect(
      updateReviewedMessageWorkflowRecord(
        launched,
        { trustedSignerHandoff: cancelledCorrelation },
        NOW_MS + 2,
      ),
    ).rejects.toMatchObject({ code: 'MESSAGE_WORKFLOW_TAMPERED' });
    const cancelled = await updateReviewedMessageWorkflowRecord(
      launched,
      { promptClaim: null, trustedSignerHandoff: cancelledCorrelation },
      NOW_MS + 2,
    );
    await value.store.replace(launched, cancelled);
    const requestSignature = vi.fn(data.response);
    await expect(
      value.coordinator.sign({
        signingId: data.signingId,
        command: data.command,
        authenticatedDocument: DOCUMENT_A,
        validated: data.validated,
        expiresAtMs: created.expiresAtMs,
        walletSession: walletSessionFor(data),
        requestSignature,
        assertExecutionContext: async () => undefined,
        assertPostPrompt: async () => data.validated,
      }),
    ).rejects.toMatchObject({ code: 'TRUSTED_SIGNER_RECOVERY_REQUIRED' });
    expect(requestSignature).not.toHaveBeenCalled();
    const recoverable = await value.store.listInterrupted();
    expect(recoverable).toEqual([
      expect.objectContaining({ trustedSignerHandoffPhase: 'cancelled_pending_ack' }),
    ]);
    expect(JSON.stringify(recoverable)).not.toContain(requestId);
    expect(JSON.stringify(recoverable)).not.toContain(cancelledCorrelation.requestDigestHex);
  });

  it('launches and pull-recovers one exact trusted signer result under the same serial key', async () => {
    const data = await fixture();
    const response = await data.response();
    const controller = new FakeReviewedMessageTrustedSignerController({
      status: 'completed',
      result: { operation: 'signMessage', ...response },
    });
    const value = setup(controller);
    const common = {
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
    };
    const assertLaunchContext = vi.fn(async () => undefined);
    await expect(
      value.coordinator.launchTrustedSigner({
        ...common,
        walletSession: walletSessionFor(data),
        assertLaunchContext,
      }),
    ).resolves.toEqual({ status: 'launched' });
    expect(controller.startCalls).toBe(1);
    expect(assertLaunchContext).toHaveBeenCalledWith(DOCUMENT_A);
    await expect(value.store.get(data.signingId)).resolves.toMatchObject({
      promptClaim: expect.any(Object),
      trustedSignerHandoff: { phase: 'launch_attempted' },
      completion: null,
    });

    const assertRecoveryContext = vi.fn(async () => undefined);
    const recover = () =>
      value.coordinator.recoverTrustedSigner({
        ...common,
        assertRecoveryContext,
        assertPostPrompt: async () => data.validated,
      });
    const [first, second] = await Promise.all([recover(), recover()]);
    expect(first).toEqual({
      status: 'completed',
      completion: expect.objectContaining({ address: data.address }),
    });
    expect(second).toEqual(first);
    expect(controller.recoverCalls).toBe(1);
    expect(controller.consumedAckCalls).toBe(1);
    expect(controller.cancelledAckCalls).toBe(0);
    expect(assertRecoveryContext).toHaveBeenCalledTimes(1);
    await expect(value.store.get(data.signingId)).resolves.toMatchObject({
      promptClaim: null,
      trustedSignerHandoff: null,
      completion: first.status === 'completed' ? first.completion : null,
    });
    await expect(value.store.listInterrupted()).resolves.toEqual([]);
  });

  it.each([
    ['outer issuance write', 'outer_write', 'rollback'],
    ['outer issuance write', 'outer_write', 'inclusive expiry'],
    ['outer issuance post-write receipt', 'outer_postwrite', 'rollback'],
    ['outer issuance post-write receipt', 'outer_postwrite', 'inclusive expiry'],
    ['launch-marker write', 'marker_write', 'rollback'],
    ['launch-marker write', 'marker_write', 'inclusive expiry'],
    ['launch-marker post-write receipt', 'marker_postwrite', 'rollback'],
    ['launch-marker post-write receipt', 'marker_postwrite', 'inclusive expiry'],
    ['final launch authorization', 'authorization', 'rollback'],
    ['final launch authorization', 'authorization', 'inclusive expiry'],
  ] as const)('rejects reviewed-message signer %s on %s (%s)', async (_label, stage, fault) => {
    const data = await fixture();
    const controller = new FakeReviewedMessageTrustedSignerController({
      status: 'unavailable',
    });
    let stableNowMs = NOW_MS;
    let oneShotNowMs: number | null = null;
    const now = () => {
      if (oneShotNowMs === null) return stableNowMs;
      const sampled = oneShotNowMs;
      oneShotNowMs = null;
      return sampled;
    };
    const value = setup(controller, { now });

    const realStart = controller.start.bind(controller);
    vi.spyOn(controller, 'start').mockImplementation((input) =>
      realStart({
        ...input,
        persistOuterCorrelation: async (correlation, bounds) => {
          if (stage !== 'outer_write') {
            return input.persistOuterCorrelation(correlation, bounds);
          }
          stableNowMs = fault === 'rollback' ? bounds.notBeforeMs - 1 : bounds.expiresAtMs;
          try {
            return await input.persistOuterCorrelation(correlation, bounds);
          } finally {
            stableNowMs = NOW_MS;
          }
        },
        persistLaunchAttempted: async (correlation, bounds) => {
          if (stage !== 'marker_write') {
            return input.persistLaunchAttempted(correlation, bounds);
          }
          stableNowMs = fault === 'rollback' ? bounds.notBeforeMs - 1 : bounds.expiresAtMs;
          try {
            return await input.persistLaunchAttempted(correlation, bounds);
          } finally {
            stableNowMs = NOW_MS;
          }
        },
        assertBeforeLaunch: async (correlation, request, bounds) => {
          if (stage !== 'authorization') {
            return input.assertBeforeLaunch(correlation, request, bounds);
          }
          stableNowMs = fault === 'rollback' ? bounds.notBeforeMs - 1 : bounds.expiresAtMs;
          try {
            return await input.assertBeforeLaunch(correlation, request, bounds);
          } finally {
            stableNowMs = NOW_MS;
          }
        },
      }),
    );

    const realReplace = value.store.replace.bind(value.store);
    let postWriteFaultInjected = false;
    vi.spyOn(value.store, 'replace').mockImplementation(async (expected, next) => {
      await realReplace(expected, next);
      const phase = next.trustedSignerHandoff?.phase;
      const targetsStage =
        (stage === 'outer_postwrite' && phase === 'issued') ||
        (stage === 'marker_postwrite' && phase === 'launch_attempted');
      if (targetsStage && !postWriteFaultInjected) {
        postWriteFaultInjected = true;
        oneShotNowMs =
          fault === 'rollback' ? next.updatedAtMs - 1 : next.trustedSignerHandoff!.expiresAtMs;
      }
    });

    await expect(
      value.coordinator.launchTrustedSigner({
        signingId: data.signingId,
        command: data.command,
        authenticatedDocument: DOCUMENT_A,
        validated: data.validated,
        expiresAtMs: NOW_MS + 300_000,
        walletSession: walletSessionFor(data),
        assertLaunchContext: async () => undefined,
      }),
    ).rejects.toThrow(/clock|expired|bounds/i);
    expect(controller.navigationCalls).toBe(0);
    if (stage === 'marker_postwrite' || stage === 'authorization') {
      await expect(value.store.get(data.signingId)).resolves.toMatchObject({
        promptClaim: expect.any(Object),
        trustedSignerHandoff: { phase: 'launch_attempted' },
      });
    } else {
      await expect(value.store.get(data.signingId)).resolves.toBeNull();
    }
  });

  it('recovers after worker recreation without requiring a still-live wallet session', async () => {
    const data = await fixture();
    const response = await data.response();
    const controller = new FakeReviewedMessageTrustedSignerController({
      status: 'completed',
      result: { operation: 'signMessage', ...response },
    });
    const value = setup(controller);
    const common = {
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
    };
    await value.coordinator.launchTrustedSigner({
      ...common,
      walletSession: walletSessionFor(data, DOCUMENT_A, {
        sessionExpiresAtMs: NOW_MS + 1,
      }),
      assertLaunchContext: async () => undefined,
    });
    expect(controller.lastRequest?.body.expiresAtMs).toBe(NOW_MS + 1);
    expect(controller.lastRequest?.body.recoveryExpiresAtMs).toBe(common.expiresAtMs);
    await expect(value.store.get(data.signingId)).resolves.toMatchObject({
      trustedSignerHandoff: {
        expiresAtMs: NOW_MS + 1,
        recoveryExpiresAtMs: common.expiresAtMs,
      },
    });

    const afterSessionExpiry = NOW_MS + 1;
    const restartedStore = new ReviewedMessageWorkflowStore(
      value.storage,
      () => afterSessionExpiry,
    );
    const restarted = new ReviewedMessageSigningCoordinator(
      restartedStore,
      () => afterSessionExpiry,
      { controller, signerOrigin: SIGNER_ORIGIN, extensionId: EXTENSION_ID },
    );
    await expect(
      restarted.recoverTrustedSigner({
        ...common,
        assertRecoveryContext: async () => undefined,
        assertPostPrompt: async () => data.validated,
      }),
    ).resolves.toMatchObject({
      status: 'completed',
      completion: { address: data.address },
    });
  });

  it('rejects a signer request beyond the wallet-session ceiling before navigation', async () => {
    const data = await fixture();
    const controller = new FakeReviewedMessageTrustedSignerController({ status: 'unavailable' });
    controller.ignoreRequestExpiryCeiling = true;
    const value = setup(controller);
    const session = walletSessionFor(data, DOCUMENT_A, { sessionExpiresAtMs: NOW_MS + 1 });

    await expect(
      value.coordinator.launchTrustedSigner({
        signingId: data.signingId,
        command: data.command,
        authenticatedDocument: DOCUMENT_A,
        validated: data.validated,
        expiresAtMs: NOW_MS + 300_000,
        walletSession: session,
        assertLaunchContext: async () => undefined,
      }),
    ).rejects.toThrow(/prelaunch|request|resource|expiry/i);
    expect(controller.navigationCalls).toBe(0);
    const request = controller.lastRequest;
    if (request === null) throw new Error('hostile trusted signer request fixture missing');
    expect(request.body.expiresAtMs).toBeGreaterThan(session.sessionExpiresAtMs);
    expect(request.body.recoveryExpiresAtMs).toBe(NOW_MS + 300_000);
    await expect(value.store.get(data.signingId)).resolves.toBeNull();
  });

  it('authorizes provider-time message prompts after semantic, live, CAS, and final browser checks', async () => {
    const data = await fixture();
    const controller = new FakeReviewedMessageTrustedSignerController({ status: 'unavailable' });
    const value = setup(controller);
    await value.coordinator.launchTrustedSigner({
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
      walletSession: walletSessionFor(data),
      assertLaunchContext: async () => undefined,
    });
    const launched = await value.store.get(data.signingId);
    const correlation = launched?.trustedSignerHandoff;
    const request = controller.lastRequest;
    if (correlation?.phase !== 'launch_attempted' || request === null) {
      throw new Error('trusted signer launch fixture missing');
    }
    const order: string[] = [];
    const assertCurrentWorkflowContext = vi.fn(async (context) => {
      order.push('current-workflow');
      expect(context).toMatchObject({
        signingId: data.signingId,
        command: data.command,
        authenticatedDocument: DOCUMENT_A,
        validated: {
          expectedAddress: data.address,
          messageBase64: data.validated.messageBase64,
        },
        expectedSignerTabId: 19,
      });
    });
    const assertFinalBrowserContext = vi.fn(async () => {
      order.push('final-browser');
    });
    const commitPromptStarted = vi.fn(async () => {
      order.push('capability-commit');
    });
    const claimWalletSessionUse = vi.fn(async (context) => {
      order.push('wallet-session-claim');
      expect(context.walletSession).toEqual(walletSessionFor(data));
    });
    await expect(
      value.coordinator.authorizeTrustedSignerPromptStart({
        requestId: correlation.requestId,
        requestDigestHex: correlation.requestDigestHex,
        request,
        providerTimeMs: correlation.launchAttemptedAtMs,
        commitPromptStarted,
        assertCurrentWorkflowContext,
        claimWalletSessionUse,
        assertFinalBrowserContext,
      }),
    ).resolves.toBeUndefined();
    expect(order).toEqual([
      'current-workflow',
      'wallet-session-claim',
      'final-browser',
      'capability-commit',
      'final-browser',
    ]);

    order.length = 0;
    await expect(
      value.coordinator.authorizeTrustedSignerPromptStart({
        requestId: correlation.requestId,
        requestDigestHex: correlation.requestDigestHex,
        request,
        providerTimeMs: correlation.launchAttemptedAtMs - 1,
        commitPromptStarted,
        assertCurrentWorkflowContext,
        claimWalletSessionUse,
        assertFinalBrowserContext,
      }),
    ).rejects.toThrow(/provider-time clock is outside the exact launched request/i);
    expect(order).toEqual([]);

    assertCurrentWorkflowContext.mockRejectedValueOnce(new Error('LIVE_DOMAIN_CHANGED'));
    claimWalletSessionUse.mockClear();
    assertFinalBrowserContext.mockClear();
    await expect(
      value.coordinator.authorizeTrustedSignerPromptStart({
        requestId: correlation.requestId,
        requestDigestHex: correlation.requestDigestHex,
        request,
        providerTimeMs: correlation.launchAttemptedAtMs,
        commitPromptStarted,
        assertCurrentWorkflowContext,
        claimWalletSessionUse,
        assertFinalBrowserContext,
      }),
    ).rejects.toThrow(/LIVE_DOMAIN_CHANGED/);
    expect(claimWalletSessionUse).not.toHaveBeenCalled();
    expect(assertFinalBrowserContext).not.toHaveBeenCalled();

    const connectRequest = await createTrustedSignerRequest({
      protocol: request.body.protocol,
      version: request.body.version,
      requestId: request.body.requestId,
      capability: request.body.capability,
      issuedAtMs: request.body.issuedAtMs,
      expiresAtMs: request.body.expiresAtMs,
      recoveryExpiresAtMs: request.body.expiresAtMs,
      context: request.body.context,
      operation: 'connect',
      expectedAddress: null,
      reviewAction: 'wallet_discovery',
    });
    await expect(
      value.coordinator.authorizeTrustedSignerPromptStart({
        requestId: correlation.requestId,
        requestDigestHex: correlation.requestDigestHex,
        request: connectRequest,
        providerTimeMs: correlation.launchAttemptedAtMs,
        commitPromptStarted,
        assertCurrentWorkflowContext,
        claimWalletSessionUse,
        assertFinalBrowserContext,
      }),
    ).rejects.toThrow(/differs/i);
    expect(assertFinalBrowserContext).not.toHaveBeenCalled();
  });

  it('rejects when the post-commit message browser proof fails after one capability commit', async () => {
    const data = await fixture();
    const controller = new FakeReviewedMessageTrustedSignerController({ status: 'unavailable' });
    const value = setup(controller);
    await value.coordinator.launchTrustedSigner({
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
      walletSession: walletSessionFor(data),
      assertLaunchContext: async () => undefined,
    });
    const launched = await value.store.get(data.signingId);
    const correlation = launched?.trustedSignerHandoff;
    const request = controller.lastRequest;
    if (correlation?.phase !== 'launch_attempted' || request === null) {
      throw new Error('trusted signer launch fixture missing');
    }

    const order: string[] = [];
    let browserProofCount = 0;
    const assertFinalBrowserContext = vi.fn(async () => {
      browserProofCount += 1;
      order.push(`final-browser-${browserProofCount}`);
      if (browserProofCount === 2) throw new Error('POST_COMMIT_BROWSER_CHANGED');
    });
    const commitPromptStarted = vi.fn(async () => {
      order.push('capability-commit');
    });

    await expect(
      value.coordinator.authorizeTrustedSignerPromptStart({
        requestId: correlation.requestId,
        requestDigestHex: correlation.requestDigestHex,
        request,
        providerTimeMs: correlation.launchAttemptedAtMs,
        commitPromptStarted,
        assertCurrentWorkflowContext: async () => undefined,
        claimWalletSessionUse: async () => undefined,
        assertFinalBrowserContext,
      }),
    ).rejects.toThrow(/POST_COMMIT_BROWSER_CHANGED/);
    expect(order).toEqual(['final-browser-1', 'capability-commit', 'final-browser-2']);
    expect(assertFinalBrowserContext).toHaveBeenCalledTimes(2);
    expect(commitPromptStarted).toHaveBeenCalledOnce();
  });

  it('keeps message abandonment queued until the capability commit releases the outer lock', async () => {
    const data = await fixture();
    const controller = new FakeReviewedMessageTrustedSignerController({ status: 'unavailable' });
    const value = setup(controller);
    await value.coordinator.launchTrustedSigner({
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
      walletSession: walletSessionFor(data),
      assertLaunchContext: async () => undefined,
    });
    const launched = await value.store.get(data.signingId);
    const correlation = launched?.trustedSignerHandoff;
    const request = controller.lastRequest;
    if (correlation?.phase !== 'launch_attempted' || request === null) {
      throw new Error('trusted signer launch fixture missing');
    }

    let signalCommitEntered!: () => void;
    const commitEntered = new Promise<void>((resolve) => {
      signalCommitEntered = resolve;
    });
    let releaseCommit!: () => void;
    const commitRelease = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    const authorization = value.coordinator.authorizeTrustedSignerPromptStart({
      requestId: correlation.requestId,
      requestDigestHex: correlation.requestDigestHex,
      request,
      providerTimeMs: correlation.launchAttemptedAtMs,
      assertCurrentWorkflowContext: async () => undefined,
      claimWalletSessionUse: async () => undefined,
      assertFinalBrowserContext: async () => undefined,
      commitPromptStarted: async () => {
        signalCommitEntered();
        await commitRelease;
      },
    });
    await commitEntered;

    let recoveryContextEntered = false;
    const abandonment = value.coordinator.abandonTrustedSigner({
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
      assertRecoveryContext: async () => {
        recoveryContextEntered = true;
      },
      assertPostPrompt: async () => data.validated,
    });
    await Promise.resolve();
    expect(recoveryContextEntered).toBe(false);
    await expect(value.store.get(data.signingId)).resolves.toMatchObject({
      trustedSignerHandoff: { phase: 'launch_attempted' },
    });

    releaseCommit();
    await expect(authorization).resolves.toBeUndefined();
    await expect(abandonment).resolves.toEqual({ status: 'abandoned' });
    expect(recoveryContextEntered).toBe(true);
    await expect(value.store.get(data.signingId)).resolves.toBeNull();
  });

  it('rejects zero, wrong-phase, partial, and multiple message launch identities', async () => {
    const data = await fixture();
    const zero = setup();
    await expect(
      zero.store.findExactTrustedSignerLaunch(
        '2be8069c-6a1d-42b8-bc5d-03c02cdff076',
        '00'.repeat(32),
      ),
    ).rejects.toThrow(/exactly one/i);

    const wrongPhase = setup();
    const issued = await persistReviewedMessageTrustedSignerHandoff({
      value: wrongPhase,
      data,
      signingId: data.signingId,
      requestId: '12e6069c-6a1d-42b8-bc5d-03c02cdff076',
      requestDigestHex: '11'.repeat(32),
      phase: 'issued',
    });
    await expect(
      wrongPhase.store.findExactTrustedSignerLaunch(
        issued.trustedSignerHandoff!.requestId,
        issued.trustedSignerHandoff!.requestDigestHex,
      ),
    ).rejects.toThrow(/not bound to an exact launched/i);

    const partial = setup();
    const partialExact = await persistReviewedMessageTrustedSignerHandoff({
      value: partial,
      data,
      signingId: data.signingId,
      requestId: '22e6069c-6a1d-42b8-bc5d-03c02cdff076',
      requestDigestHex: '22'.repeat(32),
      phase: 'launch_attempted',
    });
    await persistReviewedMessageTrustedSignerHandoff({
      value: partial,
      data,
      signingId: 'api:asset_preference:partial-collision',
      requestId: '32e6069c-6a1d-42b8-bc5d-03c02cdff076',
      requestDigestHex: partialExact.trustedSignerHandoff!.requestDigestHex,
      phase: 'launch_attempted',
    });
    await expect(
      partial.store.findExactTrustedSignerLaunch(
        partialExact.trustedSignerHandoff!.requestId,
        partialExact.trustedSignerHandoff!.requestDigestHex,
      ),
    ).rejects.toThrow(/partially collide/i);

    const multiple = setup();
    const multipleExact = await persistReviewedMessageTrustedSignerHandoff({
      value: multiple,
      data,
      signingId: data.signingId,
      requestId: '42e6069c-6a1d-42b8-bc5d-03c02cdff076',
      requestDigestHex: '44'.repeat(32),
      phase: 'launch_attempted',
    });
    await persistReviewedMessageTrustedSignerHandoff({
      value: multiple,
      data,
      signingId: 'api:asset_preference:multiple-collision',
      requestId: multipleExact.trustedSignerHandoff!.requestId,
      requestDigestHex: multipleExact.trustedSignerHandoff!.requestDigestHex,
      phase: 'launch_attempted',
    });
    await expect(
      multiple.store.findExactTrustedSignerLaunch(
        multipleExact.trustedSignerHandoff!.requestId,
        multipleExact.trustedSignerHandoff!.requestDigestHex,
      ),
    ).rejects.toThrow(/exactly one/i);
  });

  it('rechecks the exact message outer CAS before the final browser callback', async () => {
    const data = await fixture();
    const controller = new FakeReviewedMessageTrustedSignerController({ status: 'unavailable' });
    const value = setup(controller);
    await value.coordinator.launchTrustedSigner({
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
      walletSession: walletSessionFor(data),
      assertLaunchContext: async () => undefined,
    });
    const launched = await value.store.get(data.signingId);
    const correlation = launched?.trustedSignerHandoff;
    const request = controller.lastRequest;
    if (correlation?.phase !== 'launch_attempted' || request === null) {
      throw new Error('trusted signer launch fixture missing');
    }
    const assertFinalBrowserContext = vi.fn(async () => undefined);
    const claimWalletSessionUse = vi.fn(async () => undefined);
    await expect(
      value.coordinator.authorizeTrustedSignerPromptStart({
        requestId: correlation.requestId,
        requestDigestHex: correlation.requestDigestHex,
        request,
        providerTimeMs: correlation.launchAttemptedAtMs,
        commitPromptStarted,
        assertCurrentWorkflowContext: async () => {
          const [keyName, raw] = value.storage.onlyEntry();
          await value.storage.set({
            [keyName]: { ...raw, revision: Number(raw.revision) + 1 },
          });
        },
        claimWalletSessionUse,
        assertFinalBrowserContext,
      }),
    ).rejects.toMatchObject({ code: 'MESSAGE_WORKFLOW_CHANGED' });
    expect(claimWalletSessionUse).not.toHaveBeenCalled();
    expect(assertFinalBrowserContext).not.toHaveBeenCalled();
  });

  it('rechecks the exact outer CAS after an irreversible wallet-session claim', async () => {
    const data = await fixture();
    const controller = new FakeReviewedMessageTrustedSignerController({ status: 'unavailable' });
    const value = setup(controller);
    const session = walletSessionFor(data);
    await value.coordinator.launchTrustedSigner({
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
      walletSession: session,
      assertLaunchContext: async () => undefined,
    });
    const launched = await value.store.get(data.signingId);
    const correlation = launched?.trustedSignerHandoff;
    const request = controller.lastRequest;
    if (correlation?.phase !== 'launch_attempted' || request === null) {
      throw new Error('trusted signer launch fixture missing');
    }
    const assertFinalBrowserContext = vi.fn(async () => undefined);
    const claimWalletSessionUse = vi.fn(async (context) => {
      expect(context.walletSession).toEqual(session);
      const [keyName, raw] = value.storage.onlyEntry();
      await value.storage.set({
        [keyName]: { ...raw, revision: Number(raw.revision) + 1 },
      });
    });
    await expect(
      value.coordinator.authorizeTrustedSignerPromptStart({
        requestId: correlation.requestId,
        requestDigestHex: correlation.requestDigestHex,
        request,
        providerTimeMs: correlation.launchAttemptedAtMs,
        commitPromptStarted,
        assertCurrentWorkflowContext: async () => undefined,
        claimWalletSessionUse,
        assertFinalBrowserContext,
      }),
    ).rejects.toMatchObject({ code: 'MESSAGE_WORKFLOW_CHANGED' });
    expect(claimWalletSessionUse).toHaveBeenCalledOnce();
    expect(assertFinalBrowserContext).not.toHaveBeenCalled();
  });

  it('reconstructs the exact wallet-session snapshot after worker recreation', async () => {
    const data = await fixture();
    const controller = new FakeReviewedMessageTrustedSignerController({ status: 'unavailable' });
    const value = setup(controller);
    const session = walletSessionFor(data);
    await value.coordinator.launchTrustedSigner({
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
      walletSession: session,
      assertLaunchContext: async () => undefined,
    });
    const launched = await value.store.get(data.signingId);
    const correlation = launched?.trustedSignerHandoff;
    const request = controller.lastRequest;
    if (correlation?.phase !== 'launch_attempted' || request === null) {
      throw new Error('trusted signer launch fixture missing');
    }

    const restartedStore = new ReviewedMessageWorkflowStore(value.storage, () => NOW_MS);
    const restarted = new ReviewedMessageSigningCoordinator(restartedStore, () => NOW_MS, {
      controller,
      signerOrigin: SIGNER_ORIGIN,
      extensionId: EXTENSION_ID,
    });
    const claimWalletSessionUse = vi.fn(async (context) => {
      expect(context.walletSession).toEqual(session);
    });
    const assertFinalBrowserContext = vi.fn(async (context) => {
      expect(context.walletSession).toEqual(session);
    });
    await expect(
      restarted.authorizeTrustedSignerPromptStart({
        requestId: correlation.requestId,
        requestDigestHex: correlation.requestDigestHex,
        request,
        providerTimeMs: correlation.launchAttemptedAtMs,
        commitPromptStarted,
        assertCurrentWorkflowContext: async () => undefined,
        claimWalletSessionUse,
        assertFinalBrowserContext,
      }),
    ).resolves.toBeUndefined();
    expect(claimWalletSessionUse).toHaveBeenCalledOnce();
    expect(assertFinalBrowserContext).toHaveBeenCalledTimes(2);
  });

  it('cleans only known prelaunch failures and retains durable launch ambiguity', async () => {
    const data = await fixture();
    const response = await data.response();
    const common = {
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
    };
    for (const failStartAt of ['before_persist', 'after_issued'] as const) {
      const controller = new FakeReviewedMessageTrustedSignerController({
        status: 'completed',
        result: { operation: 'signMessage', ...response },
      });
      controller.failStartAt = failStartAt;
      const value = setup(controller);
      await expect(
        value.coordinator.launchTrustedSigner({
          ...common,
          walletSession: walletSessionFor(data),
          assertLaunchContext: async () => undefined,
        }),
      ).rejects.toThrow(/failed/);
      await expect(value.store.get(data.signingId)).resolves.toBeNull();
      expect(controller.navigationCalls).toBe(0);
    }

    const controller = new FakeReviewedMessageTrustedSignerController({
      status: 'completed',
      result: { operation: 'signMessage', ...response },
    });
    const ambiguous = setup(controller);
    await expect(
      ambiguous.coordinator.launchTrustedSigner({
        ...common,
        walletSession: walletSessionFor(data),
        assertLaunchContext: async () => {
          throw new Error('active document changed');
        },
      }),
    ).rejects.toThrow(/document changed/);
    expect(controller.navigationCalls).toBe(0);
    await expect(ambiguous.store.get(data.signingId)).resolves.toMatchObject({
      promptClaim: expect.any(Object),
      trustedSignerHandoff: { phase: 'launch_attempted' },
    });
  });

  it('uses immutable signer configuration before the final page/CAS launch checks', async () => {
    const data = await fixture();
    const response = await data.response();
    const controller = new FakeReviewedMessageTrustedSignerController({
      status: 'completed',
      result: { operation: 'signMessage', ...response },
    });
    const value = setup(controller, { signerOrigin: 'https://hostile-signer.example' });
    const assertLaunchContext = vi.fn(async () => undefined);
    await expect(
      value.coordinator.launchTrustedSigner({
        signingId: data.signingId,
        command: data.command,
        authenticatedDocument: DOCUMENT_A,
        validated: data.validated,
        expiresAtMs: NOW_MS + 300_000,
        walletSession: walletSessionFor(data),
        assertLaunchContext,
      }),
    ).rejects.toThrow(/differs/);
    expect(assertLaunchContext).not.toHaveBeenCalled();
    expect(controller.navigationCalls).toBe(0);
    await expect(value.store.get(data.signingId)).resolves.toMatchObject({
      trustedSignerHandoff: { phase: 'launch_attempted' },
    });
  });

  it('retries cancellation ACK from the durable receipt, then removes the whole workflow', async () => {
    const data = await fixture();
    const controller = new FakeReviewedMessageTrustedSignerController({
      status: 'cancelled',
      cancellation: {
        reason: 'USER_REJECTED',
        cancelledAtMs: NOW_MS,
        promptStarted: true,
      },
    });
    controller.failNextAck = true;
    const value = setup(controller);
    const common = {
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
    };
    await value.coordinator.launchTrustedSigner({
      ...common,
      walletSession: walletSessionFor(data),
      assertLaunchContext: async () => undefined,
    });
    const recoverInput = {
      ...common,
      assertRecoveryContext: async () => undefined,
      assertPostPrompt: async () => data.validated,
    };
    await expect(value.coordinator.recoverTrustedSigner(recoverInput)).rejects.toThrow(/ACK crash/);
    await expect(value.store.get(data.signingId)).resolves.toMatchObject({
      promptClaim: null,
      completion: null,
      trustedSignerHandoff: {
        phase: 'cancelled_pending_ack',
        reason: 'USER_REJECTED',
      },
    });
    const recoverable = await value.store.listInterrupted();
    expect(recoverable).toEqual([
      expect.objectContaining({ trustedSignerHandoffPhase: 'cancelled_pending_ack' }),
    ]);
    expect(JSON.stringify(recoverable)).not.toContain('requestDigestHex');
    expect(JSON.stringify(recoverable)).not.toContain('expectedSignerTabId');

    value.storage.failNextRemove = true;
    await expect(value.coordinator.recoverTrustedSigner(recoverInput)).rejects.toThrow(
      /durable remove failure/,
    );
    await expect(value.store.get(data.signingId)).resolves.toMatchObject({
      trustedSignerHandoff: { phase: 'cancelled_pending_ack' },
    });
    await expect(value.coordinator.recoverTrustedSigner(recoverInput)).resolves.toEqual({
      status: 'cancelled',
      cancellation:
        controller.terminal.status === 'cancelled' ? controller.terminal.cancellation : {},
    });
    expect(controller.recoverCalls).toBe(1);
    expect(controller.cancelledAckCalls).toBe(3);
    await expect(value.store.get(data.signingId)).resolves.toBeNull();
    await expect(value.store.listInterrupted()).resolves.toEqual([]);
  });

  it('explicitly abandons only an exact launch whose terminal session is unavailable', async () => {
    const data = await fixture();
    const common = {
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
    };
    const recoveryChecks = {
      assertRecoveryContext: async () => undefined,
      assertPostPrompt: async () => data.validated,
    };
    const unavailableController = new FakeReviewedMessageTrustedSignerController({
      status: 'unavailable',
    });
    const unavailable = setup(unavailableController);
    await unavailable.coordinator.launchTrustedSigner({
      ...common,
      walletSession: walletSessionFor(data),
      assertLaunchContext: async () => undefined,
    });
    await expect(
      unavailable.coordinator.abandonTrustedSigner({ ...common, ...recoveryChecks }),
    ).resolves.toEqual({ status: 'abandoned' });
    expect(unavailableController.recoverCalls).toBe(1);
    await expect(unavailable.store.get(data.signingId)).resolves.toBeNull();

    const nonterminalController = new FakeReviewedMessageTrustedSignerController({
      status: 'nonterminal',
    });
    const nonterminal = setup(nonterminalController);
    await nonterminal.coordinator.launchTrustedSigner({
      ...common,
      walletSession: walletSessionFor(data),
      assertLaunchContext: async () => undefined,
    });
    await expect(
      nonterminal.coordinator.abandonTrustedSigner({ ...common, ...recoveryChecks }),
    ).rejects.toThrow(/not terminal/);
    await expect(nonterminal.store.get(data.signingId)).resolves.toMatchObject({
      trustedSignerHandoff: { phase: 'launch_attempted' },
    });

    const response = await data.response();
    const completedController = new FakeReviewedMessageTrustedSignerController({
      status: 'completed',
      result: { operation: 'signMessage', ...response },
    });
    const completed = setup(completedController);
    await completed.coordinator.launchTrustedSigner({
      ...common,
      walletSession: walletSessionFor(data),
      assertLaunchContext: async () => undefined,
    });
    await expect(
      completed.coordinator.abandonTrustedSigner({ ...common, ...recoveryChecks }),
    ).rejects.toMatchObject({ code: 'TRUSTED_SIGNER_RECOVERY_REQUIRED' });
    await expect(completed.store.get(data.signingId)).resolves.toMatchObject({
      trustedSignerHandoff: { phase: 'launch_attempted' },
      completion: null,
    });
  });

  it('terminalizes and ACKs exact cancellation during explicit abandonment', async () => {
    const data = await fixture();
    const controller = new FakeReviewedMessageTrustedSignerController({
      status: 'cancelled',
      cancellation: {
        reason: 'WALLET_UNAVAILABLE',
        cancelledAtMs: NOW_MS,
        promptStarted: false,
      },
    });
    const value = setup(controller);
    const common = {
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
    };
    await value.coordinator.launchTrustedSigner({
      ...common,
      walletSession: walletSessionFor(data),
      assertLaunchContext: async () => undefined,
    });
    await expect(
      value.coordinator.abandonTrustedSigner({
        ...common,
        assertRecoveryContext: async () => undefined,
        assertPostPrompt: async () => data.validated,
      }),
    ).resolves.toEqual({
      status: 'cancelled',
      cancellation: {
        reason: 'WALLET_UNAVAILABLE',
        cancelledAtMs: NOW_MS,
        promptStarted: false,
      },
    });
    expect(controller.cancelledAckCalls).toBe(1);
    await expect(value.store.get(data.signingId)).resolves.toBeNull();
  });

  it('keeps launch ambiguity and never ACKs hostile trusted signer message bytes', async () => {
    const data = await fixture();
    const response = await data.response();
    const controller = new FakeReviewedMessageTrustedSignerController({
      status: 'completed',
      result: {
        operation: 'signMessage',
        ...response,
        signedMessageBase64: bytesToBase64(new TextEncoder().encode('hostile message')),
      },
    });
    const value = setup(controller);
    const common = {
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
    };
    await value.coordinator.launchTrustedSigner({
      ...common,
      walletSession: walletSessionFor(data),
      assertLaunchContext: async () => undefined,
    });
    await expect(
      value.coordinator.recoverTrustedSigner({
        ...common,
        assertRecoveryContext: async () => undefined,
        assertPostPrompt: async () => data.validated,
      }),
    ).rejects.toThrow(/changed the reviewed confirmation message/);
    expect(controller.consumedAckCalls).toBe(0);
    await expect(value.store.get(data.signingId)).resolves.toMatchObject({
      promptClaim: expect.any(Object),
      completion: null,
      trustedSignerHandoff: { phase: 'launch_attempted' },
    });
  });

  it('fails closed on signer correlation tamper or recovery beyond the outer resource', async () => {
    const value = setup();
    const data = await fixture();
    const created = await createReviewedMessageWorkflowRecord({
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
      nowMs: NOW_MS,
    });
    const claimed = await updateReviewedMessageWorkflowRecord(
      created,
      {
        promptClaim: createReviewedMessagePromptPrelaunchClaim({
          record: created,
          requestId: '92e6069c-6a1d-42b8-bc5d-03c02cdff076',
          requestedAtMs: NOW_MS,
          walletSession: walletSessionFor(data),
        }),
      },
      NOW_MS,
    );
    const correlation = {
      version: 1 as const,
      phase: 'issued' as const,
      requestId: claimed.promptClaim!.requestId,
      requestDigestHex: 'ab'.repeat(32),
      operation: 'signMessage' as const,
      expectedAddress: data.address,
      payloadDigestHex: claimed.messageDigest,
      expectedSignerTabId: 19,
      issuedAtMs: NOW_MS,
      expiresAtMs: NOW_MS + 60_000,
      recoveryExpiresAtMs: claimed.expiresAtMs,
    };
    await expect(
      updateReviewedMessageWorkflowRecord(
        claimed,
        {
          trustedSignerHandoff: {
            ...correlation,
            recoveryExpiresAtMs: claimed.expiresAtMs + 1,
          },
        },
        NOW_MS,
      ),
    ).rejects.toMatchObject({ code: 'MESSAGE_WORKFLOW_TAMPERED' });
    await expect(
      updateReviewedMessageWorkflowRecord(
        claimed,
        {
          trustedSignerHandoff: {
            ...correlation,
            capability: 'A'.repeat(43),
          } as never,
        },
        NOW_MS,
      ),
    ).rejects.toThrow();

    const issued = await updateReviewedMessageWorkflowRecord(
      claimed,
      { trustedSignerHandoff: correlation },
      NOW_MS,
    );
    const otherCreated = await createReviewedMessageWorkflowRecord({
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_B,
      validated: data.validated,
      expiresAtMs: created.expiresAtMs,
      nowMs: NOW_MS,
    });
    const otherClaimed = await updateReviewedMessageWorkflowRecord(
      otherCreated,
      {
        promptClaim: createReviewedMessagePromptPrelaunchClaim({
          record: otherCreated,
          requestId: correlation.requestId,
          requestedAtMs: NOW_MS,
          walletSession: walletSessionFor(data, DOCUMENT_B),
        }),
      },
      NOW_MS,
    );
    await expect(
      parseReviewedMessageWorkflowRecord(
        {
          ...otherClaimed,
          trustedSignerHandoff: issued.trustedSignerHandoff,
          trustedSignerHandoffBindingDigest: issued.trustedSignerHandoffBindingDigest,
        },
        NOW_MS,
      ),
    ).rejects.toMatchObject({ code: 'MESSAGE_WORKFLOW_TAMPERED' });
    await value.store.create(created);
    await value.store.replace(created, claimed);
    await value.store.replace(claimed, issued);
    const [keyName, raw] = value.storage.onlyEntry();
    value.storage.values.set(keyName, {
      ...raw,
      trustedSignerHandoff: {
        ...(raw.trustedSignerHandoff as Record<string, unknown>),
        requestDigestHex: 'cd'.repeat(32),
      },
    });
    await expect(value.store.get(data.signingId)).rejects.toMatchObject({
      code: 'MESSAGE_WORKFLOW_TAMPERED',
    });
  });

  it('rejects a reviewed-message update whose clock precedes the current revision', async () => {
    const data = await fixture();
    const created = await createReviewedMessageWorkflowRecord({
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
      nowMs: NOW_MS,
    });
    const advanced = await updateReviewedMessageWorkflowRecord(created, {}, NOW_MS + 2);

    await expect(updateReviewedMessageWorkflowRecord(advanced, {}, NOW_MS + 1)).rejects.toThrow(
      /clock moved backwards/i,
    );
  });

  it('serializes concurrent calls, prompts once, and reuses the authenticated completion', async () => {
    const value = setup();
    const data = await fixture();
    const requestSignature = vi.fn(data.response);
    const input = {
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
      walletSession: walletSessionFor(data),
      requestSignature,
      assertExecutionContext: async () => undefined,
      assertPostPrompt: async () => data.validated,
    };
    const [first, second] = await Promise.all([
      value.coordinator.sign(input),
      value.coordinator.sign(input),
    ]);
    expect(requestSignature).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);

    const restarted = new ReviewedMessageSigningCoordinator(value.store, () => NOW_MS);
    await expect(restarted.sign(input)).resolves.toEqual(first);
    expect(requestSignature).toHaveBeenCalledTimes(1);
  });

  it('requires explicit acknowledgement after an MV3 crash claim before another prompt', async () => {
    const value = setup();
    const data = await fixture();
    const record = await createReviewedMessageWorkflowRecord({
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
      nowMs: NOW_MS,
    });
    await value.store.create(record);
    const claimed = await updateReviewedMessageWorkflowRecord(
      record,
      {
        promptClaim: createReviewedMessagePromptPrelaunchClaim({
          record,
          requestId: '92e6069c-6a1d-42b8-bc5d-03c02cdff076',
          requestedAtMs: NOW_MS,
          walletSession: walletSessionFor(data),
        }),
      },
      NOW_MS,
    );
    await value.store.replace(record, claimed);
    const requestSignature = vi.fn(data.response);
    const input = {
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
      walletSession: walletSessionFor(data),
      requestSignature,
      assertExecutionContext: async () => undefined,
      assertPostPrompt: async () => data.validated,
    };
    await expect(value.coordinator.sign(input)).rejects.toMatchObject({
      code: 'INTERRUPTED_MESSAGE_PROMPT',
    });
    expect(requestSignature).not.toHaveBeenCalled();
    await expect(value.store.listInterrupted()).resolves.toEqual([
      expect.objectContaining({
        signingId: data.signingId,
        reviewedMessage: data.command,
        trustedSignerHandoffPhase: null,
      }),
    ]);
    await value.coordinator.acknowledgeInterrupted(input);
    await expect(value.store.listInterrupted()).resolves.toEqual([]);
    await expect(value.coordinator.sign(input)).resolves.toMatchObject({ address: data.address });
    expect(requestSignature).toHaveBeenCalledOnce();
  });

  it('allows no prompt on an old document and binds the next explicit click to the reload', async () => {
    const value = setup();
    const data = await fixture();
    let currentDocument = DOCUMENT_B;
    const requestSignature = vi.fn(data.response);
    const sign = (authenticatedDocument: typeof DOCUMENT_A | typeof DOCUMENT_B) =>
      value.coordinator.sign({
        signingId: data.signingId,
        command: data.command,
        authenticatedDocument,
        validated: data.validated,
        expiresAtMs: NOW_MS + 300_000,
        walletSession: walletSessionFor(data, authenticatedDocument),
        requestSignature,
        assertExecutionContext: async (expectedDocument) => {
          if (expectedDocument.documentEpoch !== currentDocument.documentEpoch) {
            throw new Error('DOCUMENT_CHANGED');
          }
        },
        assertPostPrompt: async () => data.validated,
      });

    await expect(sign(DOCUMENT_A)).rejects.toThrow(/DOCUMENT_CHANGED/);
    expect(requestSignature).not.toHaveBeenCalled();
    await expect(value.store.get(data.signingId)).resolves.toBeNull();

    currentDocument = DOCUMENT_B;
    await expect(sign(DOCUMENT_B)).resolves.toMatchObject({ address: data.address });
    expect(requestSignature).toHaveBeenCalledOnce();
  });

  it('prompts zero times when finalized asset ownership fails in the immediate preprompt check', async () => {
    const value = setup();
    const data = await fixture();
    const requestSignature = vi.fn(data.response);
    await expect(
      value.coordinator.sign({
        signingId: data.signingId,
        command: data.command,
        authenticatedDocument: DOCUMENT_A,
        validated: data.validated,
        expiresAtMs: NOW_MS + 300_000,
        walletSession: walletSessionFor(data),
        requestSignature,
        assertExecutionContext: async (_document, phase) => {
          if (phase === 'wallet_prompt') throw new Error('TARGET_OWNER_MISMATCH');
        },
        assertPostPrompt: async () => data.validated,
      }),
    ).rejects.toThrow(/TARGET_OWNER_MISMATCH/);
    expect(requestSignature).not.toHaveBeenCalled();
    await expect(value.store.get(data.signingId)).resolves.toBeNull();
  });

  it('retains an ambiguous asset-preference claim when ownership changes during the prompt', async () => {
    const value = setup();
    const data = await fixture();
    const requestSignature = vi.fn(data.response);
    await expect(
      value.coordinator.sign({
        signingId: data.signingId,
        command: data.command,
        authenticatedDocument: DOCUMENT_A,
        validated: data.validated,
        expiresAtMs: NOW_MS + 300_000,
        walletSession: walletSessionFor(data),
        requestSignature,
        assertExecutionContext: async () => undefined,
        assertPostPrompt: async () => {
          throw new Error('TARGET_OWNER_MISMATCH');
        },
      }),
    ).rejects.toThrow(/TARGET_OWNER_MISMATCH/);
    expect(requestSignature).toHaveBeenCalledOnce();
    await expect(value.store.get(data.signingId)).resolves.toMatchObject({
      promptClaim: expect.any(Object),
      completion: null,
    });
  });

  it('retains a post-prompt reload claim until explicit ACK, then requires a new click', async () => {
    const value = setup();
    const data = await fixture();
    let currentDocument: AuthenticatedDocumentBinding = DOCUMENT_A;
    const requestSignature = vi.fn(data.response);
    const sign = (authenticatedDocument: typeof DOCUMENT_A | typeof DOCUMENT_B) =>
      value.coordinator.sign({
        signingId: data.signingId,
        command: data.command,
        authenticatedDocument,
        validated: data.validated,
        expiresAtMs: NOW_MS + 300_000,
        walletSession: walletSessionFor(data, authenticatedDocument),
        requestSignature,
        assertExecutionContext: async (expectedDocument, phase) => {
          if (phase === 'post_wallet') currentDocument = DOCUMENT_B;
          if (expectedDocument.documentEpoch !== currentDocument.documentEpoch) {
            throw new Error('DOCUMENT_CHANGED');
          }
        },
        assertPostPrompt: async () => data.validated,
      });

    await expect(sign(DOCUMENT_A)).rejects.toThrow(/DOCUMENT_CHANGED/);
    expect(requestSignature).toHaveBeenCalledOnce();
    await expect(value.store.get(data.signingId)).resolves.toMatchObject({
      promptClaim: expect.any(Object),
      completion: null,
      authenticatedDocument: DOCUMENT_A,
    });
    await expect(sign(DOCUMENT_B)).rejects.toMatchObject({
      code: 'MESSAGE_WORKFLOW_COLLISION',
    });
    expect(requestSignature).toHaveBeenCalledOnce();

    await value.coordinator.acknowledgeInterrupted({
      signingId: data.signingId,
      command: data.command,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
    });
    await expect(value.store.get(data.signingId)).resolves.toBeNull();
    await expect(sign(DOCUMENT_B)).resolves.toMatchObject({ address: data.address });
    expect(requestSignature).toHaveBeenCalledTimes(2);
  });

  it('rejects altered wallet bytes and retains an ambiguous prompt claim until explicit ACK', async () => {
    const value = setup();
    const data = await fixture();
    await expect(
      value.coordinator.sign({
        signingId: data.signingId,
        command: data.command,
        authenticatedDocument: DOCUMENT_A,
        validated: data.validated,
        expiresAtMs: NOW_MS + 300_000,
        walletSession: walletSessionFor(data),
        requestSignature: async () => ({
          ...(await data.response()),
          signedMessageBase64: bytesToBase64(new TextEncoder().encode('changed')),
        }),
        assertExecutionContext: async () => undefined,
        assertPostPrompt: async () => data.validated,
      }),
    ).rejects.toThrow(/changed the reviewed confirmation message/);
    await expect(value.store.get(data.signingId)).resolves.toMatchObject({
      promptClaim: expect.any(Object),
      completion: null,
    });
    const input = {
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
      walletSession: walletSessionFor(data),
      requestSignature: vi.fn(data.response),
      assertExecutionContext: async () => undefined,
      assertPostPrompt: async () => data.validated,
    };
    await expect(value.coordinator.sign(input)).rejects.toMatchObject({
      code: 'INTERRUPTED_MESSAGE_PROMPT',
    });
    expect(input.requestSignature).not.toHaveBeenCalled();
    await value.coordinator.acknowledgeInterrupted(input);
    await expect(value.coordinator.sign(input)).resolves.toMatchObject({ address: data.address });
    expect(input.requestSignature).toHaveBeenCalledOnce();
  });

  it('retains an ambiguous claim when finalized maker readiness drifts after the prompt', async () => {
    const value = setup();
    const data = await fixture();
    const requestSignature = vi.fn(data.response);
    await expect(
      value.coordinator.sign({
        signingId: data.signingId,
        command: data.command,
        authenticatedDocument: DOCUMENT_A,
        validated: data.validated,
        expiresAtMs: NOW_MS + 300_000,
        walletSession: walletSessionFor(data),
        requestSignature,
        assertExecutionContext: async () => undefined,
        assertPostPrompt: async () => {
          throw new Error('SOURCE_DELEGATE_MISSING');
        },
      }),
    ).rejects.toThrow(/SOURCE_DELEGATE_MISSING/);
    expect(requestSignature).toHaveBeenCalledOnce();
    await expect(value.store.get(data.signingId)).resolves.toMatchObject({
      promptClaim: expect.any(Object),
      completion: null,
    });
  });

  it('rejects persisted full-command tamper even when the message fields look reusable', async () => {
    const value = setup();
    const data = await fixture();
    const record = await createReviewedMessageWorkflowRecord({
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
      nowMs: NOW_MS,
    });
    await value.store.create(record);
    const [keyName, raw] = value.storage.onlyEntry();
    value.storage.values.set(keyName, {
      ...raw,
      command: {
        ...(raw.command as Record<string, unknown>),
        targetMint: key(99),
      },
    });
    await expect(value.store.get(data.signingId)).rejects.toMatchObject({
      code: 'MESSAGE_WORKFLOW_TAMPERED',
    });
  });

  it('rejects a persisted authenticated-document swap and null document identity', async () => {
    const value = setup();
    const data = await fixture();
    const record = await createReviewedMessageWorkflowRecord({
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
      nowMs: NOW_MS,
    });
    await value.store.create(record);
    const [keyName, raw] = value.storage.onlyEntry();
    value.storage.values.set(keyName, { ...raw, authenticatedDocument: DOCUMENT_B });
    await expect(value.store.get(data.signingId)).rejects.toMatchObject({
      code: 'MESSAGE_WORKFLOW_TAMPERED',
    });
    await expect(
      createReviewedMessageWorkflowRecord({
        signingId: data.signingId,
        command: data.command,
        authenticatedDocument: {
          documentId: null,
          documentEpoch: DOCUMENT_A.documentEpoch,
        } as never,
        validated: data.validated,
        expiresAtMs: NOW_MS + 300_000,
        nowMs: NOW_MS,
      }),
    ).rejects.toThrow();
  });

  it('retains live crash claims but purges their raw records only after expiry', async () => {
    const value = setup();
    const data = await fixture();
    const record = await createReviewedMessageWorkflowRecord({
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
      nowMs: NOW_MS,
    });
    await value.store.create(record);
    const claimed = await updateReviewedMessageWorkflowRecord(
      record,
      {
        promptClaim: createReviewedMessagePromptPrelaunchClaim({
          record,
          requestId: '92e6069c-6a1d-42b8-bc5d-03c02cdff076',
          requestedAtMs: NOW_MS,
          walletSession: walletSessionFor(data),
        }),
      },
      NOW_MS,
    );
    await value.store.replace(record, claimed);
    await expect(value.store.purgeInvalidOrExpired()).resolves.toBe(0);
    expect(value.storage.values.size).toBe(1);
    const expired = new ReviewedMessageWorkflowStore(value.storage, () => NOW_MS + 300_000);
    await expect(expired.purgeInvalidOrExpired()).resolves.toBe(1);
    expect(value.storage.values.size).toBe(0);
  });

  it('rejects aliased v4 records and removes them from recovery listings and purge', async () => {
    const value = setup();
    const data = await fixture();
    const record = await createReviewedMessageWorkflowRecord({
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
      nowMs: NOW_MS,
    });
    const claimed = await updateReviewedMessageWorkflowRecord(
      record,
      {
        promptClaim: createReviewedMessagePromptPrelaunchClaim({
          record,
          requestId: 'a2e6069c-6a1d-42b8-bc5d-03c02cdff076',
          requestedAtMs: NOW_MS,
          walletSession: walletSessionFor(data),
        }),
      },
      NOW_MS,
    );
    await value.store.createPromptClaimed(claimed);
    const aliasSigningId = `${data.signingId}:alias`;
    const aliasKey = `desk:reviewed-message:v4:${aliasSigningId}`;
    value.storage.values.set(aliasKey, structuredClone(claimed));

    await expect(value.store.get(aliasSigningId)).rejects.toMatchObject({
      code: 'MESSAGE_WORKFLOW_TAMPERED',
    });
    await expect(value.store.listInterrupted()).resolves.toEqual([
      expect.objectContaining({ signingId: data.signingId }),
    ]);
    expect(value.storage.values.has(aliasKey)).toBe(false);

    value.storage.values.set(aliasKey, structuredClone(claimed));
    await expect(value.store.purgeInvalidOrExpired()).resolves.toBe(1);
    expect(value.storage.values.has(aliasKey)).toBe(false);
    expect(value.storage.values.has(`desk:reviewed-message:v4:${data.signingId}`)).toBe(true);
  });

  it('purges obsolete privacy-sensitive exact-family versions and preserves unrelated storage', async () => {
    const value = setup();
    value.storage.values.set('desk:reviewed-message:v3:api:offer_attempt:legacy', {
      promptClaim: { walletSession: 'missing-v4-reference' },
    });
    value.storage.values.set('desk:reviewed-message:v2:api:offer_attempt:legacy', {
      signatureBase64: 'sensitive-v2-signature',
    });
    value.storage.values.set('desk:reviewed-message:v1:', { keep: true });
    value.storage.values.set('unrelated:setting', { keep: true });
    await expect(value.store.purgeInvalidOrExpired()).resolves.toBe(3);
    expect(value.storage.values.has('desk:reviewed-message:v3:api:offer_attempt:legacy')).toBe(
      false,
    );
    expect(value.storage.values.has('desk:reviewed-message:v2:api:offer_attempt:legacy')).toBe(
      false,
    );
    expect(value.storage.values.has('desk:reviewed-message:v1:')).toBe(false);
    expect(value.storage.values.has('unrelated:setting')).toBe(true);
  });
});
