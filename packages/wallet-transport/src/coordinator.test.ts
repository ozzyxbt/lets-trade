import { bytesToBase64, bytesToHex, sha256 } from '@desk/domain';
import { describe, expect, it } from 'vitest';

import {
  TrustedSignerCapabilityCoordinator,
  type TrustedSignerCapabilityCoordinatorOptions,
  type TrustedSignerCapabilityPersistence,
  type TrustedSignerCapabilityRecord,
} from './coordinator.js';
import {
  createTrustedSignerRequest,
  type TrustedSignerDocumentIdentity,
  type TrustedSignerLaunchDocumentIdentity,
  type TrustedSignerRequestBody,
} from './protocol.js';

const address = '11111111111111111111111111111111';
const extensionId = 'a'.repeat(32);
const capability = 'A'.repeat(43);
const claimId = 'B'.repeat(43);
const nowMs = 1_800_000_000_000;
const signerDocument: TrustedSignerDocumentIdentity = {
  origin: 'https://signer.desk.example',
  pathname: '/extension-wallet/v1/resume/',
  tabId: 91,
  documentId: 'signer-document-1',
  frameId: 0,
  documentLifecycle: 'active',
};
const launchDocument: TrustedSignerLaunchDocumentIdentity = {
  ...signerDocument,
  pathname: '/extension-wallet/v1/',
  documentId: 'launch-document-1',
};
const coordinatorBinding = { signerOrigin: signerDocument.origin, extensionId } as const;

class YieldingMemoryPersistence implements TrustedSignerCapabilityPersistence {
  readonly records = new Map<string, unknown>();
  writes = 0;
  removes = 0;
  failNextRead = false;
  failNextList = false;
  failNextWrite = false;
  failNextRemove = false;

  async read(key: string): Promise<unknown | null> {
    await Promise.resolve();
    if (this.failNextRead) {
      this.failNextRead = false;
      throw new Error('simulated read failure');
    }
    const value = this.records.get(key);
    return value === undefined ? null : structuredClone(value);
  }

  async list(): Promise<readonly { key: string; value: unknown }[]> {
    await Promise.resolve();
    if (this.failNextList) {
      this.failNextList = false;
      throw new Error('simulated list failure');
    }
    return [...this.records].map(([key, value]) => ({
      key,
      value: structuredClone(value),
    }));
  }

  async write(key: string, record: TrustedSignerCapabilityRecord): Promise<void> {
    await Promise.resolve();
    if (this.failNextWrite) {
      this.failNextWrite = false;
      throw new Error('simulated write failure');
    }
    this.writes += 1;
    this.records.set(key, structuredClone(record));
  }

  async remove(key: string): Promise<void> {
    await Promise.resolve();
    if (this.failNextRemove) {
      this.failNextRemove = false;
      throw new Error('simulated remove failure');
    }
    this.removes += 1;
    this.records.delete(key);
  }
}

async function request(requestCapability = capability) {
  const message = new TextEncoder().encode('Desk wallet confirmation');
  const body: TrustedSignerRequestBody = {
    protocol: 'desk-trusted-wallet',
    version: 1,
    requestId: '123e4567-e89b-42d3-a456-426614174000',
    capability: requestCapability,
    issuedAtMs: nowMs,
    expiresAtMs: nowMs + 60_000,
    recoveryExpiresAtMs: nowMs + 3_600_000,
    context: {
      extensionId,
      signerOrigin: signerDocument.origin,
      signerPath: '/extension-wallet/v1/',
      marketplaceOrigin: 'https://collectorcrypt.com',
      marketplaceRouteKey: `https://collectorcrypt.com/assets/solana/${address}`,
      marketplaceDocumentId: 'marketplace-document-1',
      targetMint: address,
      chain: 'solana:devnet',
    },
    operation: 'signMessage',
    expectedAddress: address,
    reviewAction: 'wallet_confirmation',
    messageBase64: bytesToBase64(message),
    payloadDigestHex: bytesToHex(await sha256(message)),
  };
  return createTrustedSignerRequest(body);
}

async function transactionRequest(requestCapability: string) {
  const transaction = new Uint8Array([1, 2, 3, 4]);
  const body: TrustedSignerRequestBody = {
    protocol: 'desk-trusted-wallet',
    version: 1,
    requestId: '123e4567-e89b-42d3-a456-426614174001',
    capability: requestCapability,
    issuedAtMs: nowMs,
    expiresAtMs: nowMs + 60_000,
    recoveryExpiresAtMs: nowMs + 3_600_000,
    context: {
      extensionId,
      signerOrigin: signerDocument.origin,
      signerPath: '/extension-wallet/v1/',
      marketplaceOrigin: 'https://collectorcrypt.com',
      marketplaceRouteKey: `https://collectorcrypt.com/assets/solana/${address}`,
      marketplaceDocumentId: 'marketplace-document-1',
      targetMint: address,
      chain: 'solana:devnet',
    },
    operation: 'signTransaction',
    expectedAddress: address,
    reviewAction: 'cancel',
    transactionBase64: bytesToBase64(transaction),
    transactionKind: 'legacy',
    payloadDigestHex: bytesToHex(await sha256(transaction)),
  };
  return createTrustedSignerRequest(body);
}

async function persistClaimed(
  coordinator: TrustedSignerCapabilityCoordinator,
  requestCapability = capability,
) {
  const redeemed = await coordinator.redeem({
    capability: requestCapability,
    launchDocument,
    nowMs: nowMs + 1,
  });
  if (redeemed.phase !== 'fragment_redeemed') throw new Error('Expected redeemed capability');
  return coordinator.claim({
    capability: requestCapability,
    resumeDigestHex: redeemed.resumeDigestHex,
    claimId,
    signerDocument,
    nowMs: nowMs + 2,
  });
}

async function persistPromptStarted(
  coordinator: TrustedSignerCapabilityCoordinator,
  requestCapability = capability,
) {
  const issued = await coordinator.issue({
    request: await request(requestCapability),
    expectedSignerTabId: signerDocument.tabId,
    nowMs,
    signerOrigin: signerDocument.origin,
    extensionId,
  });
  await persistClaimed(coordinator, requestCapability);
  const claimFields = {
    capability: requestCapability,
    claimId,
    requestId: issued.request.body.requestId,
    requestDigestHex: issued.request.requestDigestHex,
    signerDocument,
  };
  await coordinator.markPromptStarted({ ...claimFields, nowMs: nowMs + 3 });
  return { issued, claimFields };
}

async function persistCompleted(
  coordinator: TrustedSignerCapabilityCoordinator,
  requestCapability = capability,
) {
  const { issued, claimFields } = await persistPromptStarted(coordinator, requestCapability);
  const result = {
    operation: 'signMessage' as const,
    address,
    signedMessageBase64:
      issued.request.body.operation === 'signMessage' ? issued.request.body.messageBase64 : '',
    signatureBase64: bytesToBase64(new Uint8Array(64).fill(7)),
  };
  const completed = await coordinator.complete({
    ...claimFields,
    result,
    nowMs: nowMs + 3,
  });
  return { completed, claimFields, result };
}

describe('trusted signer serialized coordinator', () => {
  it('authorizes one prompt start between a serialized snapshot and durable transition', async () => {
    const persistence = new YieldingMemoryPersistence();
    let authorizationCalls = 0;
    let persistedPhaseDuringAuthorization: unknown;
    let currentPhaseDuringAuthorization: unknown;
    let nextPhaseDuringAuthorization: unknown;
    let signalAuthorizationEntered!: () => void;
    const authorizationEntered = new Promise<void>((resolve) => {
      signalAuthorizationEntered = resolve;
    });
    let releaseAuthorization!: () => void;
    const authorizationRelease = new Promise<void>((resolve) => {
      releaseAuthorization = resolve;
    });
    const options: TrustedSignerCapabilityCoordinatorOptions = {
      now: () => nowMs + 2,
      authorizePromptStart: async ({ current, next }) => {
        authorizationCalls += 1;
        persistedPhaseDuringAuthorization = (
          persistence.records.get(capability) as { phase?: unknown } | undefined
        )?.phase;
        currentPhaseDuringAuthorization = current.phase;
        nextPhaseDuringAuthorization = next.phase;
        signalAuthorizationEntered();
        await authorizationRelease;
      },
    };
    const coordinator = new TrustedSignerCapabilityCoordinator(
      persistence,
      coordinatorBinding,
      options,
    );
    const duplicateCoordinator = new TrustedSignerCapabilityCoordinator(
      persistence,
      coordinatorBinding,
      options,
    );
    const issued = await coordinator.issue({
      request: await request(),
      expectedSignerTabId: signerDocument.tabId,
      nowMs,
      signerOrigin: signerDocument.origin,
      extensionId,
    });
    await persistClaimed(coordinator);
    const promptInput = {
      capability,
      claimId,
      requestId: issued.request.body.requestId,
      requestDigestHex: issued.request.requestDigestHex,
      signerDocument,
      nowMs: nowMs + 2,
    };

    const first = coordinator.markPromptStarted(promptInput);
    await authorizationEntered;
    const second = duplicateCoordinator.markPromptStarted(promptInput);
    await Promise.resolve();

    expect(authorizationCalls).toBe(1);
    expect(persistedPhaseDuringAuthorization).toBe('claimed');
    expect(currentPhaseDuringAuthorization).toBe('claimed');
    expect(nextPhaseDuringAuthorization).toBe('prompt_started');
    expect(persistence.records.get(capability)).toMatchObject({ phase: 'claimed', revision: 2 });

    releaseAuthorization();
    const prompts = await Promise.allSettled([first, second]);
    expect(prompts.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    expect(prompts.filter(({ status }) => status === 'rejected')).toHaveLength(1);
    expect(authorizationCalls).toBe(1);
    expect(persistence.records.get(capability)).toMatchObject({
      phase: 'prompt_started',
      revision: 3,
    });
    expect(persistence.writes).toBe(4);
  });

  it('releases the capability queue while provider authorization waits on the workflow lock', async () => {
    const persistence = new YieldingMemoryPersistence();
    let workflowTail = Promise.resolve();
    const withWorkflowLock = async <Result>(operation: () => Promise<Result>): Promise<Result> => {
      const previous = workflowTail;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      workflowTail = previous.then(() => gate);
      await previous;
      try {
        return await operation();
      } finally {
        release();
      }
    };
    const coordinator = new TrustedSignerCapabilityCoordinator(persistence, coordinatorBinding, {
      now: () => nowMs + 2,
      authorizePromptStart: () => withWorkflowLock(async () => undefined),
    });
    const issued = await coordinator.issue({
      request: await request(),
      expectedSignerTabId: signerDocument.tabId,
      nowMs,
      signerOrigin: signerDocument.origin,
      extensionId,
    });
    await persistClaimed(coordinator);
    let releaseRecovery!: () => void;
    const recoveryMayRead = new Promise<void>((resolve) => {
      releaseRecovery = resolve;
    });
    let signalRecoveryLocked!: () => void;
    const recoveryLocked = new Promise<void>((resolve) => {
      signalRecoveryLocked = resolve;
    });
    const recovery = withWorkflowLock(async () => {
      signalRecoveryLocked();
      await recoveryMayRead;
      const inspected = await coordinator.readStored(capability);
      expect(inspected).toMatchObject({ status: 'valid', record: { phase: 'claimed' } });
    });
    await recoveryLocked;
    const prompt = coordinator.markPromptStarted({
      capability,
      claimId,
      requestId: issued.request.body.requestId,
      requestDigestHex: issued.request.requestDigestHex,
      signerDocument,
      nowMs: nowMs + 2,
    });
    await Promise.resolve();
    releaseRecovery();

    await expect(recovery).resolves.toBeUndefined();
    await expect(prompt).resolves.toMatchObject({ phase: 'prompt_started', revision: 3 });
  });

  it('does not authorize an invalid transition and leaves a rejected authorization claimed', async () => {
    const persistence = new YieldingMemoryPersistence();
    let authorizationCalls = 0;
    let signalAuthorizationEntered!: () => void;
    const authorizationEntered = new Promise<void>((resolve) => {
      signalAuthorizationEntered = resolve;
    });
    let releaseAuthorization!: () => void;
    const authorizationRelease = new Promise<void>((resolve) => {
      releaseAuthorization = resolve;
    });
    const options: TrustedSignerCapabilityCoordinatorOptions = {
      now: () => nowMs + 2,
      authorizePromptStart: async () => {
        authorizationCalls += 1;
        if (authorizationCalls === 1) {
          signalAuthorizationEntered();
          await authorizationRelease;
          throw new Error('live provider-time authorization rejected');
        }
      },
    };
    const coordinator = new TrustedSignerCapabilityCoordinator(
      persistence,
      coordinatorBinding,
      options,
    );
    const duplicateCoordinator = new TrustedSignerCapabilityCoordinator(
      persistence,
      coordinatorBinding,
      options,
    );
    const issued = await coordinator.issue({
      request: await request(),
      expectedSignerTabId: signerDocument.tabId,
      nowMs,
      signerOrigin: signerDocument.origin,
      extensionId,
    });
    await persistClaimed(coordinator);
    const promptInput = {
      capability,
      claimId,
      requestId: issued.request.body.requestId,
      requestDigestHex: issued.request.requestDigestHex,
      signerDocument,
      nowMs: nowMs + 2,
    };

    await expect(
      coordinator.markPromptStarted({ ...promptInput, claimId: 'C'.repeat(43) }),
    ).rejects.toThrow(/claim differs/u);
    expect(authorizationCalls).toBe(0);

    const denied = coordinator.markPromptStarted(promptInput);
    await authorizationEntered;
    const concurrent = duplicateCoordinator.markPromptStarted(promptInput);
    releaseAuthorization();
    const deniedPrompts = await Promise.allSettled([denied, concurrent]);
    expect(deniedPrompts).toHaveLength(2);
    expect(deniedPrompts.every(({ status }) => status === 'rejected')).toBe(true);
    await expect(denied).rejects.toThrow(/live provider-time authorization rejected/u);
    await expect(concurrent).rejects.toThrow(/already being authorized/u);
    expect(authorizationCalls).toBe(1);
    expect(persistence.records.get(capability)).toMatchObject({ phase: 'claimed', revision: 2 });
    expect(persistence.writes).toBe(3);

    await expect(coordinator.markPromptStarted(promptInput)).resolves.toMatchObject({
      phase: 'prompt_started',
      revision: 3,
    });
    expect(authorizationCalls).toBe(2);
    expect(persistence.writes).toBe(4);
  });

  it('rechecks the inclusive request expiry after a delayed authorization', async () => {
    const persistence = new YieldingMemoryPersistence();
    let freshNowMs = nowMs + 2;
    const coordinator = new TrustedSignerCapabilityCoordinator(persistence, coordinatorBinding, {
      now: () => freshNowMs,
      authorizePromptStart: async ({ current }) => {
        freshNowMs = current.request.body.expiresAtMs;
      },
    });
    const issued = await coordinator.issue({
      request: await request(),
      expectedSignerTabId: signerDocument.tabId,
      nowMs,
      signerOrigin: signerDocument.origin,
      extensionId,
    });
    await persistClaimed(coordinator);

    await expect(
      coordinator.markPromptStarted({
        capability,
        claimId,
        requestId: issued.request.body.requestId,
        requestDigestHex: issued.request.requestDigestHex,
        signerDocument,
        nowMs: nowMs + 2,
      }),
    ).rejects.toThrow(/expired during prompt authorization/u);
    expect(persistence.records.get(capability)).toMatchObject({ phase: 'claimed', revision: 2 });
    expect(persistence.writes).toBe(3);
  });

  it('persists only one of two concurrent claims and prompt starts', async () => {
    const persistence = new YieldingMemoryPersistence();
    const coordinator = new TrustedSignerCapabilityCoordinator(persistence, coordinatorBinding);
    const duplicateCoordinator = new TrustedSignerCapabilityCoordinator(
      persistence,
      coordinatorBinding,
    );
    const issued = await coordinator.issue({
      request: await request(),
      expectedSignerTabId: signerDocument.tabId,
      nowMs,
      signerOrigin: signerDocument.origin,
      extensionId,
    });
    const redeemed = await coordinator.redeem({
      capability,
      launchDocument,
      nowMs: nowMs + 1,
    });
    if (redeemed.phase !== 'fragment_redeemed') throw new Error('Expected redeemed capability');
    const claimInput = {
      capability,
      resumeDigestHex: redeemed.resumeDigestHex,
      claimId,
      signerDocument,
      nowMs: nowMs + 2,
    };
    const claims = await Promise.allSettled([
      coordinator.claim(claimInput),
      duplicateCoordinator.claim(claimInput),
    ]);
    expect(claims.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    expect(claims.filter(({ status }) => status === 'rejected')).toHaveLength(1);
    expect(persistence.records.get(capability)).toMatchObject({ phase: 'claimed', revision: 2 });

    const promptInput = {
      capability,
      claimId,
      requestId: issued.request.body.requestId,
      requestDigestHex: issued.request.requestDigestHex,
      signerDocument,
      nowMs: nowMs + 3,
    };
    const prompts = await Promise.allSettled([
      coordinator.markPromptStarted(promptInput),
      duplicateCoordinator.markPromptStarted(promptInput),
    ]);
    expect(prompts.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    expect(prompts.filter(({ status }) => status === 'rejected')).toHaveLength(1);
    expect(persistence.records.get(capability)).toMatchObject({
      phase: 'prompt_started',
      revision: 3,
    });
    expect(persistence.writes).toBe(4);
    await expect(
      coordinator.cancel({
        ...promptInput,
        reason: 'USER_REJECTED',
        nowMs: nowMs + 60_001,
      }),
    ).resolves.toMatchObject({ phase: 'cancelled', promptStartedAtMs: nowMs + 3 });
    expect(persistence.writes).toBe(5);
    await expect(coordinator.purgeExpired(capability, nowMs + 60_000)).resolves.toBe(false);
    await expect(coordinator.purgeExpired(capability, nowMs + 3_600_000)).resolves.toBe(true);
  });

  it('acks an identical completion idempotently without another write', async () => {
    const persistence = new YieldingMemoryPersistence();
    const coordinator = new TrustedSignerCapabilityCoordinator(persistence, coordinatorBinding);
    const issued = await coordinator.issue({
      request: await request(),
      expectedSignerTabId: signerDocument.tabId,
      nowMs,
      signerOrigin: signerDocument.origin,
      extensionId,
    });
    await persistClaimed(coordinator);
    const claimFields = {
      capability,
      claimId,
      requestId: issued.request.body.requestId,
      requestDigestHex: issued.request.requestDigestHex,
      signerDocument,
    };
    await coordinator.markPromptStarted({ ...claimFields, nowMs: nowMs + 2 });
    const result = {
      operation: 'signMessage' as const,
      address,
      signedMessageBase64:
        issued.request.body.operation === 'signMessage' ? issued.request.body.messageBase64 : '',
      signatureBase64: bytesToBase64(new Uint8Array(64).fill(7)),
    };
    const completed = await coordinator.complete({
      ...claimFields,
      result,
      nowMs: nowMs + 3,
    });
    const writesAfterCompletion = persistence.writes;
    await expect(
      coordinator.complete({ ...claimFields, result, nowMs: nowMs + 4 }),
    ).resolves.toEqual(completed);
    expect(persistence.writes).toBe(writesAfterCompletion);
    await expect(
      coordinator.complete({
        ...claimFields,
        result: { ...result, signatureBase64: bytesToBase64(new Uint8Array(64).fill(8)) },
        nowMs: nowMs + 4,
      }),
    ).rejects.toThrow(/different exact bytes/u);
    await expect(coordinator.purgeExpired(capability, nowMs + 60_000)).resolves.toBe(false);
    await expect(coordinator.purgeExpired(capability, nowMs + 3_600_000)).resolves.toBe(true);
    expect(persistence.records.has(capability)).toBe(false);
  });

  it('never acknowledges failed persistence and permits an exact retry after restart', async () => {
    const persistence = new YieldingMemoryPersistence();
    const coordinator = new TrustedSignerCapabilityCoordinator(persistence, coordinatorBinding);
    const requestValue = await request();

    persistence.failNextWrite = true;
    await expect(
      coordinator.issue({
        request: requestValue,
        expectedSignerTabId: signerDocument.tabId,
        nowMs,
        signerOrigin: signerDocument.origin,
        extensionId,
      }),
    ).rejects.toThrow(/simulated write failure/u);
    expect(persistence.records.has(capability)).toBe(false);

    const issued = await coordinator.issue({
      request: requestValue,
      expectedSignerTabId: signerDocument.tabId,
      nowMs,
      signerOrigin: signerDocument.origin,
      extensionId,
    });
    persistence.failNextWrite = true;
    await expect(
      coordinator.redeem({ capability, launchDocument, nowMs: nowMs + 1 }),
    ).rejects.toThrow(/simulated write failure/u);
    expect(persistence.records.get(capability)).toMatchObject({ phase: 'pending', revision: 0 });
    const redeemed = await coordinator.redeem({
      capability,
      launchDocument,
      nowMs: nowMs + 1,
    });
    if (redeemed.phase !== 'fragment_redeemed') throw new Error('Expected redeemed capability');
    persistence.failNextWrite = true;
    await expect(
      coordinator.claim({
        capability,
        resumeDigestHex: redeemed.resumeDigestHex,
        claimId,
        signerDocument,
        nowMs: nowMs + 2,
      }),
    ).rejects.toThrow(/simulated write failure/u);
    expect(persistence.records.get(capability)).toMatchObject({
      phase: 'fragment_redeemed',
      revision: 1,
    });
    await coordinator.claim({
      capability,
      resumeDigestHex: redeemed.resumeDigestHex,
      claimId,
      signerDocument,
      nowMs: nowMs + 2,
    });

    const claimFields = {
      capability,
      claimId,
      requestId: issued.request.body.requestId,
      requestDigestHex: issued.request.requestDigestHex,
      signerDocument,
    };
    persistence.failNextWrite = true;
    await expect(
      coordinator.markPromptStarted({ ...claimFields, nowMs: nowMs + 3 }),
    ).rejects.toThrow(/simulated write failure/u);
    expect(persistence.records.get(capability)).toMatchObject({ phase: 'claimed', revision: 2 });
    await coordinator.markPromptStarted({ ...claimFields, nowMs: nowMs + 3 });

    const result = {
      operation: 'signMessage' as const,
      address,
      signedMessageBase64:
        issued.request.body.operation === 'signMessage' ? issued.request.body.messageBase64 : '',
      signatureBase64: bytesToBase64(new Uint8Array(64).fill(7)),
    };
    persistence.failNextWrite = true;
    await expect(
      coordinator.complete({ ...claimFields, result, nowMs: nowMs + 3 }),
    ).rejects.toThrow(/simulated write failure/u);
    expect(persistence.records.get(capability)).toMatchObject({
      phase: 'prompt_started',
      revision: 3,
    });
    await coordinator.complete({ ...claimFields, result, nowMs: nowMs + 3 });

    const afterWorkerRestart = new TrustedSignerCapabilityCoordinator(
      persistence,
      coordinatorBinding,
    );
    await expect(
      afterWorkerRestart.recoverCompleted({
        capability,
        claimId,
        requestId: issued.request.body.requestId,
        requestDigestHex: issued.request.requestDigestHex,
        nowMs: nowMs + 60_001,
      }),
    ).resolves.toEqual(result);

    const handoff = {
      capability,
      claimId,
      requestId: issued.request.body.requestId,
      requestDigestHex: issued.request.requestDigestHex,
      result,
      nowMs: nowMs + 60_002,
    };
    persistence.failNextRemove = true;
    await expect(afterWorkerRestart.acknowledgeCompletedHandoff(handoff)).rejects.toThrow(
      /simulated remove failure/u,
    );
    expect(persistence.records.get(capability)).toMatchObject({ phase: 'completed' });
    await expect(afterWorkerRestart.acknowledgeCompletedHandoff(handoff)).resolves.toEqual(result);
    expect(persistence.records.has(capability)).toBe(false);

    const cancellationCapability = 'N'.repeat(43);
    const cancellationRequest = await request(cancellationCapability);
    await afterWorkerRestart.issue({
      request: cancellationRequest,
      expectedSignerTabId: signerDocument.tabId,
      nowMs,
      signerOrigin: signerDocument.origin,
      extensionId,
    });
    await persistClaimed(afterWorkerRestart, cancellationCapability);
    const cancellationInput = {
      capability: cancellationCapability,
      claimId,
      requestId: cancellationRequest.body.requestId,
      requestDigestHex: cancellationRequest.requestDigestHex,
      signerDocument,
      reason: 'USER_REJECTED' as const,
      nowMs: nowMs + 2,
    };
    await expect(
      afterWorkerRestart.acknowledgeCancelledHandoff({
        capability: cancellationCapability,
        claimId,
        requestId: cancellationRequest.body.requestId,
        requestDigestHex: cancellationRequest.requestDigestHex,
        reason: 'USER_REJECTED',
        cancelledAtMs: nowMs + 2,
        promptStartedAtMs: null,
        nowMs: nowMs + 3,
      }),
    ).rejects.toThrow(/exact cancelled/u);
    expect(persistence.records.get(cancellationCapability)).toMatchObject({ phase: 'claimed' });
    persistence.failNextWrite = true;
    await expect(afterWorkerRestart.cancel(cancellationInput)).rejects.toThrow(
      /simulated write failure/u,
    );
    expect(persistence.records.get(cancellationCapability)).toMatchObject({ phase: 'claimed' });
    await expect(afterWorkerRestart.cancel(cancellationInput)).resolves.toMatchObject({
      phase: 'cancelled',
    });
    const cancellationHandoff = {
      capability: cancellationCapability,
      claimId,
      requestId: cancellationRequest.body.requestId,
      requestDigestHex: cancellationRequest.requestDigestHex,
      reason: 'USER_REJECTED' as const,
      cancelledAtMs: nowMs + 2,
      promptStartedAtMs: null,
      nowMs: nowMs + 3,
    };
    await expect(
      afterWorkerRestart.acknowledgeCancelledHandoff({
        ...cancellationHandoff,
        reason: 'WALLET_ERROR',
      }),
    ).rejects.toThrow(/exact cancelled/u);
    persistence.failNextRemove = true;
    await expect(
      afterWorkerRestart.acknowledgeCancelledHandoff(cancellationHandoff),
    ).rejects.toThrow(/simulated remove failure/u);
    expect(persistence.records.get(cancellationCapability)).toMatchObject({
      phase: 'cancelled',
    });
    await expect(
      afterWorkerRestart.acknowledgeCancelledHandoff(cancellationHandoff),
    ).resolves.toBeUndefined();
    expect(persistence.records.has(cancellationCapability)).toBe(false);
  });

  it('removes only one exact downstream handoff under an acknowledgement race', async () => {
    const persistence = new YieldingMemoryPersistence();
    const coordinator = new TrustedSignerCapabilityCoordinator(persistence, coordinatorBinding);
    const duplicateCoordinator = new TrustedSignerCapabilityCoordinator(
      persistence,
      coordinatorBinding,
    );
    const { completed, result } = await persistCompleted(coordinator);
    const handoff = {
      capability,
      claimId,
      requestId: completed.request.body.requestId,
      requestDigestHex: completed.request.requestDigestHex,
      result,
      nowMs: nowMs + 4,
    };
    await expect(
      coordinator.acknowledgeCompletedHandoff({
        ...handoff,
        result: {
          ...result,
          signatureBase64: bytesToBase64(new Uint8Array(64).fill(8)),
        },
      }),
    ).rejects.toThrow(/exact completed result bytes/u);
    expect(persistence.records.has(capability)).toBe(true);

    const acknowledgements = await Promise.allSettled([
      coordinator.acknowledgeCompletedHandoff(handoff),
      duplicateCoordinator.acknowledgeCompletedHandoff(handoff),
    ]);
    expect(acknowledgements.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    expect(acknowledgements.filter(({ status }) => status === 'rejected')).toHaveLength(1);
    expect(persistence.removes).toBe(1);
    expect(persistence.records.has(capability)).toBe(false);
  });

  it('safely inspects and purges malformed keys, tampered records, and inclusive expiry', async () => {
    const persistence = new YieldingMemoryPersistence();
    const coordinator = new TrustedSignerCapabilityCoordinator(persistence, coordinatorBinding);
    const promptedCapability = 'C'.repeat(43);
    const completedCapability = 'D'.repeat(43);
    const malformedCapability = 'E'.repeat(43);
    const mismatchedCapability = 'F'.repeat(43);
    const missingCapability = 'G'.repeat(43);

    const pending = await coordinator.issue({
      request: await request(),
      expectedSignerTabId: signerDocument.tabId,
      nowMs,
      signerOrigin: signerDocument.origin,
      extensionId,
    });
    const { issued: prompted } = await persistPromptStarted(coordinator, promptedCapability);
    const { completed } = await persistCompleted(coordinator, completedCapability);
    persistence.records.set(malformedCapability, { version: 1, phase: 'pending' });
    persistence.records.set('invalid-logical-suffix', structuredClone(pending));
    persistence.records.set(mismatchedCapability, structuredClone(prompted));

    await expect(coordinator.readStored(missingCapability)).resolves.toEqual({
      status: 'missing',
      key: missingCapability,
    });
    await expect(coordinator.readStored(malformedCapability)).resolves.toEqual({
      status: 'malformed',
      key: malformedCapability,
    });
    const listed = await coordinator.listStored();
    expect(listed).toHaveLength(6);
    expect(listed.filter(({ status }) => status === 'valid')).toHaveLength(3);
    expect(listed.filter(({ status }) => status === 'malformed')).toHaveLength(3);

    const firstPurge = await coordinator.purgeMalformedOrExpired(nowMs + 60_000);
    expect(firstPurge).toEqual({
      scanned: 6,
      removedMalformed: 3,
      removedExpired: 1,
      retained: 2,
      disappeared: 0,
    });
    expect(persistence.records.has(capability)).toBe(false);
    expect(persistence.records.get(promptedCapability)).toMatchObject({
      phase: 'prompt_started',
    });
    expect(persistence.records.get(completedCapability)).toEqual(completed);

    await expect(coordinator.purgeMalformedOrExpired(nowMs + 3_600_000)).resolves.toEqual({
      scanned: 2,
      removedMalformed: 0,
      removedExpired: 2,
      retained: 0,
      disappeared: 0,
    });
    expect(persistence.records.size).toBe(0);
  });

  it('rejects and purges canonical-integrity or configured-binding tampering on every read', async () => {
    const persistence = new YieldingMemoryPersistence();
    const coordinator = new TrustedSignerCapabilityCoordinator(persistence, coordinatorBinding);
    const messageCapability = 'I'.repeat(43);
    const digestCapability = 'J'.repeat(43);
    const transactionCapability = 'K'.repeat(43);
    const originCapability = 'L'.repeat(43);
    const extensionCapability = 'M'.repeat(43);

    const { completed: messageRecord, result } = await persistCompleted(
      coordinator,
      messageCapability,
    );
    await expect(
      coordinator.recoverCompleted({
        capability: messageCapability,
        claimId,
        requestId: messageRecord.request.body.requestId,
        requestDigestHex: messageRecord.request.requestDigestHex,
        nowMs: nowMs + 60_001,
      }),
    ).resolves.toEqual(result);
    const tamperedMessage = structuredClone(messageRecord);
    if (tamperedMessage.request.body.operation !== 'signMessage') {
      throw new Error('expected signMessage fixture');
    }
    tamperedMessage.request.body.messageBase64 = bytesToBase64(
      new TextEncoder().encode('tampered persisted message'),
    );
    persistence.records.set(messageCapability, tamperedMessage);

    const digestRecord = await coordinator.issue({
      request: await request(digestCapability),
      expectedSignerTabId: signerDocument.tabId,
      nowMs,
      signerOrigin: signerDocument.origin,
      extensionId,
    });
    digestRecord.request.requestDigestHex = `${digestRecord.request.requestDigestHex.startsWith('0') ? '1' : '0'}${digestRecord.request.requestDigestHex.slice(1)}`;
    persistence.records.set(digestCapability, digestRecord);

    const transactionRecord = await coordinator.issue({
      request: await transactionRequest(transactionCapability),
      expectedSignerTabId: signerDocument.tabId,
      nowMs,
      signerOrigin: signerDocument.origin,
      extensionId,
    });
    if (transactionRecord.request.body.operation !== 'signTransaction') {
      throw new Error('expected signTransaction fixture');
    }
    transactionRecord.request.body.transactionBase64 = bytesToBase64(new Uint8Array([4, 3, 2, 1]));
    persistence.records.set(transactionCapability, transactionRecord);

    const originRecord = await coordinator.issue({
      request: await request(originCapability),
      expectedSignerTabId: signerDocument.tabId,
      nowMs,
      signerOrigin: signerDocument.origin,
      extensionId,
    });
    originRecord.request = await createTrustedSignerRequest({
      ...originRecord.request.body,
      context: {
        ...originRecord.request.body.context,
        signerOrigin: 'https://other-signer.desk.example',
      },
    });
    persistence.records.set(originCapability, originRecord);

    const extensionRecord = await coordinator.issue({
      request: await request(extensionCapability),
      expectedSignerTabId: signerDocument.tabId,
      nowMs,
      signerOrigin: signerDocument.origin,
      extensionId,
    });
    extensionRecord.request = await createTrustedSignerRequest({
      ...extensionRecord.request.body,
      context: {
        ...extensionRecord.request.body.context,
        extensionId: 'b'.repeat(32),
      },
    });
    persistence.records.set(extensionCapability, extensionRecord);

    for (const key of [
      messageCapability,
      digestCapability,
      transactionCapability,
      originCapability,
      extensionCapability,
    ]) {
      await expect(coordinator.readStored(key)).resolves.toEqual({ status: 'malformed', key });
    }
    await expect(coordinator.purgeMalformedOrExpired(nowMs + 1)).resolves.toEqual({
      scanned: 5,
      removedMalformed: 5,
      removedExpired: 0,
      retained: 0,
      disappeared: 0,
    });
    expect(persistence.records.size).toBe(0);
  });

  it('rejects well-shaped persisted records with impossible phase history', async () => {
    const persistence = new YieldingMemoryPersistence();
    const coordinator = new TrustedSignerCapabilityCoordinator(persistence, coordinatorBinding);
    const semanticCapability = 'O'.repeat(43);
    const issued = await coordinator.issue({
      request: await request(semanticCapability),
      expectedSignerTabId: signerDocument.tabId,
      nowMs,
      signerOrigin: signerDocument.origin,
      extensionId,
    });
    const redeemed = await coordinator.redeem({
      capability: semanticCapability,
      launchDocument,
      nowMs: nowMs + 1,
    });
    if (redeemed.phase !== 'fragment_redeemed') {
      throw new Error('Expected redeemed capability');
    }

    const impossibleRedeemedRecords = [
      { ...redeemed, revision: 8 },
      {
        ...redeemed,
        launchDocument: { ...redeemed.launchDocument, tabId: signerDocument.tabId + 1 },
      },
      { ...redeemed, redeemedAtMs: issued.request.body.expiresAtMs },
    ];
    for (const record of impossibleRedeemedRecords) {
      persistence.records.set(semanticCapability, record);
      await expect(coordinator.readStored(semanticCapability)).resolves.toEqual({
        status: 'malformed',
        key: semanticCapability,
      });
    }

    persistence.records.set(semanticCapability, redeemed);
    const claimed = await coordinator.claim({
      capability: semanticCapability,
      resumeDigestHex: redeemed.resumeDigestHex,
      claimId,
      signerDocument,
      nowMs: nowMs + 2,
    });
    const impossibleClaimedRecords = [
      { ...claimed, claimedAtMs: redeemed.redeemedAtMs - 1 },
      {
        ...claimed,
        signerDocument: {
          ...claimed.signerDocument,
          documentId: claimed.launchDocument.documentId,
        },
      },
    ];
    for (const record of impossibleClaimedRecords) {
      persistence.records.set(semanticCapability, record);
      await expect(coordinator.readStored(semanticCapability)).resolves.toEqual({
        status: 'malformed',
        key: semanticCapability,
      });
    }
  });

  it('fails closed on read/list/remove errors and retries malformed cleanup', async () => {
    const persistence = new YieldingMemoryPersistence();
    const coordinator = new TrustedSignerCapabilityCoordinator(persistence, coordinatorBinding);
    await coordinator.issue({
      request: await request(),
      expectedSignerTabId: signerDocument.tabId,
      nowMs,
      signerOrigin: signerDocument.origin,
      extensionId,
    });
    persistence.failNextRead = true;
    await expect(coordinator.readStored(capability)).rejects.toThrow(/simulated read failure/u);
    await expect(coordinator.readStored(capability)).resolves.toMatchObject({ status: 'valid' });
    persistence.failNextList = true;
    await expect(coordinator.listStored()).rejects.toThrow(/simulated list failure/u);
    await expect(coordinator.listStored()).resolves.toHaveLength(1);

    const malformedCapability = 'H'.repeat(43);
    persistence.records.set(malformedCapability, { hostile: true });
    persistence.failNextRemove = true;
    await expect(coordinator.purgeMalformedOrExpired(nowMs + 1)).rejects.toThrow(
      /simulated remove failure/u,
    );
    expect(persistence.records.has(malformedCapability)).toBe(true);
    await expect(coordinator.purgeMalformedOrExpired(nowMs + 1)).resolves.toMatchObject({
      removedMalformed: 1,
      retained: 1,
    });
  });
});
