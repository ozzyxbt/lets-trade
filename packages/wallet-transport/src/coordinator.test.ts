import { bytesToBase64, bytesToHex, sha256 } from '@desk/domain';
import { describe, expect, it } from 'vitest';

import {
  TrustedSignerCapabilityCoordinator,
  type TrustedSignerCapabilityPersistence,
  type TrustedSignerCapabilityRecord,
} from './coordinator.js';
import {
  createTrustedSignerRequest,
  type TrustedSignerDocumentIdentity,
  type TrustedSignerRequestBody,
} from './protocol.js';

const address = '11111111111111111111111111111111';
const extensionId = 'a'.repeat(32);
const capability = 'A'.repeat(43);
const claimId = 'B'.repeat(43);
const nowMs = 1_800_000_000_000;
const signerDocument: TrustedSignerDocumentIdentity = {
  origin: 'https://signer.desk.example',
  pathname: '/extension-wallet/v1/',
  tabId: 91,
  documentId: 'signer-document-1',
  frameId: 0,
  documentLifecycle: 'active',
};

class YieldingMemoryPersistence implements TrustedSignerCapabilityPersistence {
  readonly records = new Map<string, TrustedSignerCapabilityRecord>();
  writes = 0;

  async read(key: string): Promise<unknown | null> {
    await Promise.resolve();
    const value = this.records.get(key);
    return value === undefined ? null : structuredClone(value);
  }

  async write(key: string, record: TrustedSignerCapabilityRecord): Promise<void> {
    await Promise.resolve();
    this.writes += 1;
    this.records.set(key, structuredClone(record));
  }

  async remove(key: string): Promise<void> {
    await Promise.resolve();
    this.records.delete(key);
  }
}

async function request() {
  const message = new TextEncoder().encode('Desk wallet confirmation');
  const body: TrustedSignerRequestBody = {
    protocol: 'desk-trusted-wallet',
    version: 1,
    requestId: '123e4567-e89b-42d3-a456-426614174000',
    capability,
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

describe('trusted signer serialized coordinator', () => {
  it('persists only one of two concurrent claims and prompt starts', async () => {
    const persistence = new YieldingMemoryPersistence();
    const coordinator = new TrustedSignerCapabilityCoordinator(persistence);
    const duplicateCoordinator = new TrustedSignerCapabilityCoordinator(persistence);
    const issued = await coordinator.issue({
      request: await request(),
      expectedSignerTabId: signerDocument.tabId,
      nowMs,
      signerOrigin: signerDocument.origin,
      extensionId,
    });
    const claimInput = {
      capability,
      claimId,
      signerDocument,
      nowMs: nowMs + 1,
    };
    const claims = await Promise.allSettled([
      coordinator.claim(claimInput),
      duplicateCoordinator.claim(claimInput),
    ]);
    expect(claims.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    expect(claims.filter(({ status }) => status === 'rejected')).toHaveLength(1);
    expect(persistence.records.get(capability)).toMatchObject({ phase: 'claimed', revision: 1 });

    const promptInput = {
      capability,
      claimId,
      requestId: issued.request.body.requestId,
      requestDigestHex: issued.request.requestDigestHex,
      signerDocument,
      nowMs: nowMs + 2,
    };
    const prompts = await Promise.allSettled([
      coordinator.markPromptStarted(promptInput),
      duplicateCoordinator.markPromptStarted(promptInput),
    ]);
    expect(prompts.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    expect(prompts.filter(({ status }) => status === 'rejected')).toHaveLength(1);
    expect(persistence.records.get(capability)).toMatchObject({
      phase: 'prompt_started',
      revision: 2,
    });
    expect(persistence.writes).toBe(3);
    await expect(
      coordinator.cancel({
        ...promptInput,
        reason: 'USER_REJECTED',
        nowMs: nowMs + 60_001,
      }),
    ).resolves.toMatchObject({ phase: 'cancelled', promptStartedAtMs: nowMs + 2 });
    expect(persistence.writes).toBe(4);
    await expect(coordinator.purgeExpired(capability, nowMs + 60_000)).resolves.toBe(false);
    await expect(coordinator.purgeExpired(capability, nowMs + 3_600_000)).resolves.toBe(true);
  });

  it('acks an identical completion idempotently without another write', async () => {
    const persistence = new YieldingMemoryPersistence();
    const coordinator = new TrustedSignerCapabilityCoordinator(persistence);
    const issued = await coordinator.issue({
      request: await request(),
      expectedSignerTabId: signerDocument.tabId,
      nowMs,
      signerOrigin: signerDocument.origin,
      extensionId,
    });
    await coordinator.claim({
      capability,
      claimId,
      signerDocument,
      nowMs: nowMs + 1,
    });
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
});
