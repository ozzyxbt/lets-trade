import { bytesToBase64, bytesToHex, sha256 } from '@desk/domain';
import { describe, expect, it } from 'vitest';

import {
  createTrustedSignerRequest,
  trustedSignerResumeDigest,
  type TrustedSignerDocumentIdentity,
  type TrustedSignerLaunchDocumentIdentity,
  type TrustedSignerRequestBody,
} from './protocol.js';
import {
  cancelTrustedSignerCapability,
  claimTrustedSignerCapability,
  completeTrustedSignerCapability,
  issueTrustedSignerCapability,
  markTrustedSignerPromptStarted,
  redeemTrustedSignerLaunchFragment,
  recoverTrustedSignerCompletedResult,
  TrustedSignerCapabilityRecordSchema,
  verifyTrustedSignerCancelledHandoff,
} from './state.js';

const address = '11111111111111111111111111111111';
const nowMs = 1_800_000_000_000;
const capability = 'A'.repeat(43);
const claimId = 'B'.repeat(43);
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
      extensionId: 'a'.repeat(32),
      signerOrigin: signerDocument.origin,
      signerPath: '/extension-wallet/v1/',
      marketplaceOrigin: 'https://phygitals.com',
      marketplaceRouteKey: `https://phygitals.com/asset/${address}`,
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

async function claimedRecord() {
  const pending = await issueTrustedSignerCapability({
    request: await request(),
    expectedSignerTabId: signerDocument.tabId,
    nowMs,
    signerOrigin: signerDocument.origin,
    extensionId: 'a'.repeat(32),
  });
  const redeemed = redeemTrustedSignerLaunchFragment({
    record: pending,
    capability,
    launchDocument,
    resumeDigestHex: await trustedSignerResumeDigest(capability),
    nowMs: nowMs + 1,
  });
  return claimTrustedSignerCapability({
    record: redeemed,
    capability,
    resumeDigestHex: redeemed.resumeDigestHex,
    claimId,
    signerDocument,
    nowMs: nowMs + 2,
  });
}

function claimFields(record: Awaited<ReturnType<typeof claimedRecord>>) {
  return {
    claimId,
    requestId: record.request.body.requestId,
    requestDigestHex: record.request.requestDigestHex,
    signerDocument,
  };
}

describe('trusted signer capability state', () => {
  it('requires a persisted one-shot claim and prompt-start before completion', async () => {
    const claimed = await claimedRecord();
    expect(claimed).toMatchObject({ phase: 'claimed', revision: 2, claimId });

    expect(() =>
      completeTrustedSignerCapability({
        record: claimed,
        ...claimFields(claimed),
        result: {
          operation: 'signMessage',
          address,
          signedMessageBase64:
            claimed.request.body.operation === 'signMessage'
              ? claimed.request.body.messageBase64
              : '',
          signatureBase64: bytesToBase64(new Uint8Array(64).fill(7)),
        },
        nowMs: nowMs + 2,
      }),
    ).toThrow(/prompt/u);

    const prompted = markTrustedSignerPromptStarted({
      record: claimed,
      ...claimFields(claimed),
      nowMs: nowMs + 2,
    });
    expect(prompted).toMatchObject({ phase: 'prompt_started', revision: 3 });
    const exactResult = {
      operation: 'signMessage' as const,
      address,
      signedMessageBase64:
        prompted.request.body.operation === 'signMessage'
          ? prompted.request.body.messageBase64
          : '',
      signatureBase64: bytesToBase64(new Uint8Array(64).fill(7)),
    };
    expect(() =>
      completeTrustedSignerCapability({
        record: prompted,
        ...claimFields(claimed),
        result: {
          ...exactResult,
          address: 'Vote111111111111111111111111111111111111111',
        },
        nowMs: nowMs + 3,
      }),
    ).toThrow(/different account/u);
    const completed = completeTrustedSignerCapability({
      record: prompted,
      ...claimFields(claimed),
      result: exactResult,
      nowMs: nowMs + 3,
    });
    expect(completed).toMatchObject({ phase: 'completed', revision: 4, result: exactResult });
    const afterWorkerRestart = TrustedSignerCapabilityRecordSchema.parse(
      JSON.parse(JSON.stringify(completed)),
    );
    expect(
      recoverTrustedSignerCompletedResult({
        record: afterWorkerRestart,
        capability,
        claimId,
        requestId: completed.request.body.requestId,
        requestDigestHex: completed.request.requestDigestHex,
        nowMs: nowMs + 4,
      }),
    ).toEqual(exactResult);
    expect(
      recoverTrustedSignerCompletedResult({
        record: afterWorkerRestart,
        capability,
        claimId,
        requestId: completed.request.body.requestId,
        requestDigestHex: completed.request.requestDigestHex,
        nowMs: nowMs + 60_000,
      }),
    ).toEqual(exactResult);
    expect(() =>
      recoverTrustedSignerCompletedResult({
        record: afterWorkerRestart,
        capability,
        claimId,
        requestId: completed.request.body.requestId,
        requestDigestHex: completed.request.requestDigestHex,
        nowMs: nowMs + 3_600_000,
      }),
    ).toThrow(/recovery expiry/u);
    expect(() =>
      recoverTrustedSignerCompletedResult({
        record: afterWorkerRestart,
        capability,
        claimId,
        requestId: completed.request.body.requestId,
        requestDigestHex: `${completed.request.requestDigestHex.startsWith('0') ? '1' : '0'}${completed.request.requestDigestHex.slice(1)}`,
        nowMs: nowMs + 4,
      }),
    ).toThrow(/recoverable/u);
    expect(
      completeTrustedSignerCapability({
        record: afterWorkerRestart,
        ...claimFields(claimed),
        result: exactResult,
        nowMs: nowMs + 4,
      }),
    ).toEqual(afterWorkerRestart);
    expect(() =>
      completeTrustedSignerCapability({
        record: afterWorkerRestart,
        ...claimFields(claimed),
        result: { ...exactResult, signatureBase64: bytesToBase64(new Uint8Array(64).fill(8)) },
        nowMs: nowMs + 4,
      }),
    ).toThrow(/different exact bytes/u);
    expect(() =>
      markTrustedSignerPromptStarted({
        record: completed,
        ...claimFields(claimed),
        nowMs: nowMs + 4,
      }),
    ).toThrow();
  });

  it('rejects replay, replacement documents, wrong tabs, and expired capabilities', async () => {
    const requestValue = await request();
    const pending = await issueTrustedSignerCapability({
      request: requestValue,
      expectedSignerTabId: signerDocument.tabId,
      nowMs,
      signerOrigin: signerDocument.origin,
      extensionId: 'a'.repeat(32),
    });
    const redeemed = redeemTrustedSignerLaunchFragment({
      record: pending,
      capability,
      launchDocument,
      resumeDigestHex: await trustedSignerResumeDigest(capability),
      nowMs: nowMs + 1,
    });
    if (redeemed.phase !== 'fragment_redeemed') throw new Error('Expected redeemed capability');
    expect(() =>
      claimTrustedSignerCapability({
        record: redeemed,
        capability,
        resumeDigestHex: redeemed.resumeDigestHex,
        claimId,
        signerDocument: { ...signerDocument, tabId: 92 },
        nowMs: nowMs + 2,
      }),
    ).toThrow(/different tab/u);
    expect(() =>
      claimTrustedSignerCapability({
        record: redeemed,
        capability,
        resumeDigestHex: redeemed.resumeDigestHex,
        claimId,
        signerDocument: { ...signerDocument, documentId: launchDocument.documentId },
        nowMs: nowMs + 2,
      }),
    ).toThrow(/document/u);
    const claimed = await claimedRecord();
    expect(() =>
      claimTrustedSignerCapability({
        record: claimed,
        capability,
        resumeDigestHex: claimed.resumeDigestHex,
        claimId,
        signerDocument,
        nowMs: nowMs + 3,
      }),
    ).toThrow(/already claimed/u);
    expect(() =>
      markTrustedSignerPromptStarted({
        record: claimed,
        ...claimFields(claimed),
        signerDocument: { ...signerDocument, documentId: 'replacement-document' },
        nowMs: nowMs + 2,
      }),
    ).toThrow(/document/u);
    expect(() =>
      markTrustedSignerPromptStarted({
        record: claimed,
        ...claimFields(claimed),
        nowMs,
      }),
    ).toThrow(/backwards/u);
    expect(() =>
      markTrustedSignerPromptStarted({
        record: claimed,
        ...claimFields(claimed),
        nowMs: nowMs + 60_000,
      }),
    ).toThrow(/expired/u);
  });

  it('makes cancellation terminal whether or not a prompt started', async () => {
    const claimed = await claimedRecord();
    const cancelled = cancelTrustedSignerCapability({
      record: claimed,
      ...claimFields(claimed),
      reason: 'USER_REJECTED',
      nowMs: nowMs + 2,
    });
    expect(cancelled).toMatchObject({
      phase: 'cancelled',
      promptStartedAtMs: null,
      reason: 'USER_REJECTED',
    });
    const acknowledgement = {
      record: cancelled,
      capability,
      claimId,
      requestId: cancelled.request.body.requestId,
      requestDigestHex: cancelled.request.requestDigestHex,
      reason: 'USER_REJECTED' as const,
      cancelledAtMs: nowMs + 2,
      promptStartedAtMs: null,
      nowMs: nowMs + 3,
    };
    expect(() => verifyTrustedSignerCancelledHandoff(acknowledgement)).not.toThrow();
    for (const mismatch of [
      { ...acknowledgement, record: claimed },
      { ...acknowledgement, capability: 'C'.repeat(43) },
      { ...acknowledgement, claimId: 'C'.repeat(43) },
      {
        ...acknowledgement,
        requestId: '223e4567-e89b-42d3-a456-426614174000',
      },
      { ...acknowledgement, requestDigestHex: '0'.repeat(64) },
      { ...acknowledgement, reason: 'WALLET_ERROR' as const },
      { ...acknowledgement, cancelledAtMs: nowMs + 3 },
      { ...acknowledgement, promptStartedAtMs: nowMs + 1 },
    ]) {
      expect(() => verifyTrustedSignerCancelledHandoff(mismatch)).toThrow(/exact cancelled/u);
    }
    expect(() =>
      verifyTrustedSignerCancelledHandoff({
        ...acknowledgement,
        nowMs: cancelled.request.body.expiresAtMs,
      }),
    ).toThrow(/bounded recovery expiry/u);
    expect(() =>
      cancelTrustedSignerCapability({
        record: cancelled,
        ...claimFields(claimed),
        reason: 'USER_REJECTED',
        nowMs: nowMs + 3,
      }),
    ).toThrow(/terminal/u);
  });

  it('persists a same-claim result returned after request expiry but before recovery expiry', async () => {
    const claimed = await claimedRecord();
    const prompted = markTrustedSignerPromptStarted({
      record: claimed,
      ...claimFields(claimed),
      nowMs: nowMs + 59_999,
    });
    const result = {
      operation: 'signMessage' as const,
      address,
      signedMessageBase64:
        prompted.request.body.operation === 'signMessage'
          ? prompted.request.body.messageBase64
          : '',
      signatureBase64: bytesToBase64(new Uint8Array(64).fill(7)),
    };
    const completed = completeTrustedSignerCapability({
      record: prompted,
      ...claimFields(claimed),
      result,
      nowMs: nowMs + 60_001,
    });
    expect(completed).toMatchObject({ phase: 'completed' });
    expect(() =>
      completeTrustedSignerCapability({
        record: prompted,
        ...claimFields(claimed),
        result,
        nowMs: nowMs + 3_600_000,
      }),
    ).toThrow(/recovery expiry/u);
  });

  it('allows a started prompt to persist late user rejection until recovery expiry', async () => {
    const claimed = await claimedRecord();
    const prompted = markTrustedSignerPromptStarted({
      record: claimed,
      ...claimFields(claimed),
      nowMs: nowMs + 59_999,
    });
    const cancelled = cancelTrustedSignerCapability({
      record: prompted,
      ...claimFields(claimed),
      reason: 'USER_REJECTED',
      nowMs: nowMs + 60_001,
    });
    expect(cancelled).toMatchObject({
      phase: 'cancelled',
      promptStartedAtMs: nowMs + 59_999,
      reason: 'USER_REJECTED',
    });
    expect(() =>
      cancelTrustedSignerCapability({
        record: prompted,
        ...claimFields(claimed),
        reason: 'USER_REJECTED',
        nowMs: nowMs + 3_600_000,
      }),
    ).toThrow(/bounded expiry/u);
  });
});
