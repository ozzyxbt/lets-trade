import { base64ToBytes, bytesToBase64, bytesToHex, sha256 } from '@desk/domain';
import {
  createTrustedSignerRequest,
  TRUSTED_SIGNER_PATH,
  type TrustedSignerRequestBody,
} from '@desk/wallet-transport';
import { PublicKey } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';

import { authenticatedDocumentFromTrustedDocumentId } from '../../src/bridge/authenticated-document';
import type { ReviewedTransactionCommand } from '../../src/bridge/reviewed-signing';
import {
  assertTrustedSignerRequestMatchesWorkflow,
  transactionTrustedSignerExpectation,
} from '../../src/transactions/trusted-signer-workflow';

const EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop';
const SIGNER_ORIGIN = 'https://signer.desk.example';
const REQUEST_ID = '7de4ba54-d1c8-4df3-9e3d-6b3047160f72';
const CAPABILITY = 'A'.repeat(43);
const DOCUMENT = authenticatedDocumentFromTrustedDocumentId('document-a');

function key(seed: number): string {
  return new PublicKey(Uint8Array.from({ length: 32 }, () => seed)).toBase58();
}

function command(): ReviewedTransactionCommand {
  return {
    type: 'SIGN_REVIEWED_TRANSACTION',
    tabId: 7,
    origin: 'https://collectorcrypt.com',
    routeKey: 'https://collectorcrypt.com/assets/solana/example',
    targetMint: key(1),
    walletId: 'standard:phantom',
    address: key(2),
    chain: 'solana:devnet',
    transactionBase64: bytesToBase64(Uint8Array.of(1, 2, 3, 4)),
    transactionKind: 'legacy',
    timeoutMs: 60_000,
    review: {
      action: 'cancel',
      payer: key(2),
      recentBlockhash: key(3),
      expectedClusterGenesisHash: key(4),
      programId: key(5),
      canonicalOfferBase64: bytesToBase64(Uint8Array.of(9, 8, 7, 6)),
    },
  };
}

async function fixture() {
  const reviewed = command();
  const expectation = transactionTrustedSignerExpectation(reviewed, DOCUMENT);
  const body: TrustedSignerRequestBody = {
    protocol: 'desk-trusted-wallet',
    version: 1,
    requestId: REQUEST_ID,
    capability: CAPABILITY,
    issuedAtMs: 1_000,
    expiresAtMs: 121_000,
    recoveryExpiresAtMs: 601_000,
    context: {
      ...expectation.context,
      extensionId: EXTENSION_ID,
      signerOrigin: SIGNER_ORIGIN,
      signerPath: TRUSTED_SIGNER_PATH,
    },
    operation: 'signTransaction',
    expectedAddress: reviewed.address,
    reviewAction: 'cancel',
    transactionBase64: reviewed.transactionBase64,
    transactionKind: 'legacy',
    payloadDigestHex: bytesToHex(await sha256(base64ToBytes(reviewed.transactionBase64))),
  };
  const digestRequest = await createTrustedSignerRequest(body);
  if (digestRequest.body.operation !== 'signTransaction') {
    throw new Error('Expected transaction request fixture');
  }
  const correlation = {
    version: 1,
    phase: 'issued',
    requestId: digestRequest.body.requestId,
    requestDigestHex: digestRequest.requestDigestHex,
    operation: digestRequest.body.operation,
    expectedAddress: digestRequest.body.expectedAddress,
    payloadDigestHex: digestRequest.body.payloadDigestHex,
    expectedSignerTabId: 99,
    issuedAtMs: digestRequest.body.issuedAtMs,
    expiresAtMs: digestRequest.body.expiresAtMs,
    recoveryExpiresAtMs: digestRequest.body.recoveryExpiresAtMs,
  } as const;
  return { reviewed, expectation, request: digestRequest, correlation };
}

describe('trusted signer reviewed-workflow request boundary', () => {
  it('accepts the exact transient request and non-secret outer correlation', async () => {
    const value = await fixture();
    await expect(
      assertTrustedSignerRequestMatchesWorkflow({
        rawRequest: value.request,
        rawCorrelation: value.correlation,
        expectation: value.expectation,
        signerOrigin: SIGNER_ORIGIN,
        extensionId: EXTENSION_ID,
        requestExpiresAtMs: 121_000,
        resourceExpiresAtMs: 601_000,
      }),
    ).resolves.toEqual(value.request);
    expect(JSON.stringify(value.correlation)).not.toContain(CAPABILITY);
    expect(JSON.stringify(value.correlation)).not.toContain('claimId');
  });

  it.each([
    [
      'route',
      (value: Awaited<ReturnType<typeof fixture>>) => ({
        ...value.expectation,
        context: {
          ...value.expectation.context,
          marketplaceRouteKey: 'https://collectorcrypt.com/assets/other',
        },
      }),
    ],
    [
      'document',
      (value: Awaited<ReturnType<typeof fixture>>) => ({
        ...value.expectation,
        context: { ...value.expectation.context, marketplaceDocumentId: 'document-b' },
      }),
    ],
    [
      'chain',
      (value: Awaited<ReturnType<typeof fixture>>) => ({
        ...value.expectation,
        context: { ...value.expectation.context, chain: 'solana:localnet' as const },
      }),
    ],
    [
      'action',
      (value: Awaited<ReturnType<typeof fixture>>) => ({
        ...value.expectation,
        operation: { ...value.expectation.operation, reviewAction: 'create_prep' as const },
      }),
    ],
    [
      'kind',
      (value: Awaited<ReturnType<typeof fixture>>) => ({
        ...value.expectation,
        operation: { ...value.expectation.operation, transactionKind: 'versioned' as const },
      }),
    ],
  ] as const)('rejects a changed %s before signer navigation', async (_name, mutateExpectation) => {
    const value = await fixture();
    const expectation = mutateExpectation(value) as typeof value.expectation;
    await expect(
      assertTrustedSignerRequestMatchesWorkflow({
        rawRequest: value.request,
        rawCorrelation: value.correlation,
        expectation,
        signerOrigin: SIGNER_ORIGIN,
        extensionId: EXTENSION_ID,
        requestExpiresAtMs: 121_000,
        resourceExpiresAtMs: 601_000,
      }),
    ).rejects.toThrow(/differs/);
  });

  it('rejects a request whose recovery exceeds the reviewed resource', async () => {
    const value = await fixture();
    await expect(
      assertTrustedSignerRequestMatchesWorkflow({
        rawRequest: value.request,
        rawCorrelation: value.correlation,
        expectation: value.expectation,
        signerOrigin: SIGNER_ORIGIN,
        extensionId: EXTENSION_ID,
        requestExpiresAtMs: 121_000,
        resourceExpiresAtMs: 600_999,
      }),
    ).rejects.toThrow(/resource/);
  });

  it('rejects a live request that exceeds its separate provider deadline', async () => {
    const value = await fixture();
    await expect(
      assertTrustedSignerRequestMatchesWorkflow({
        rawRequest: value.request,
        rawCorrelation: value.correlation,
        expectation: value.expectation,
        signerOrigin: SIGNER_ORIGIN,
        extensionId: EXTENSION_ID,
        requestExpiresAtMs: value.request.body.expiresAtMs - 1,
        resourceExpiresAtMs: 601_000,
      }),
    ).rejects.toThrow(/resource/);
  });
});
