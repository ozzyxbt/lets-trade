import { bytesToBase64, bytesToHex, sha256 } from '@desk/domain';
import { describe, expect, it } from 'vitest';

import {
  createTrustedSignerRequest,
  normalizeTrustedSignerLaunchSender,
  normalizeTrustedSignerSender,
  parseTrustedSignerLaunchFragment,
  parseTrustedSignerOrigin,
  parseTrustedSignerResumeFragment,
  TRUSTED_SIGNER_PATH,
  TRUSTED_SIGNER_RESUME_PATH,
  TrustedSignerClaimedResponseSchema,
  TrustedSignerExternalMessageSchema,
  TrustedSignerExternalResponseSchema,
  trustedSignerLaunchUrl,
  trustedSignerResumeDigest,
  trustedSignerResumeUrl,
  validateTrustedSignerRequest,
  type TrustedSignerRequestBody,
} from './protocol.js';

const extensionId = 'a'.repeat(32);
const capability = 'A'.repeat(43);
const address = '11111111111111111111111111111111';
const signerOrigin = 'https://signer.desk.example';
const nowMs = 1_800_000_000_000;

async function signMessageBody(
  overrides: Partial<TrustedSignerRequestBody> = {},
): Promise<TrustedSignerRequestBody> {
  const messageBase64 = bytesToBase64(new TextEncoder().encode('reviewed-message'));
  return {
    protocol: 'desk-trusted-wallet',
    version: 1,
    requestId: '123e4567-e89b-42d3-a456-426614174000',
    capability,
    issuedAtMs: nowMs,
    expiresAtMs: nowMs + 60_000,
    recoveryExpiresAtMs: nowMs + 3_600_000,
    context: {
      extensionId,
      signerOrigin,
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
    messageBase64,
    payloadDigestHex: bytesToHex(await sha256(new TextEncoder().encode('reviewed-message'))),
    ...overrides,
  } as TrustedSignerRequestBody;
}

describe('trusted signer origin and sender', () => {
  it('allows exact HTTPS origins and explicit 127.0.0.1 development origins only', () => {
    expect(parseTrustedSignerOrigin(signerOrigin)).toBe(signerOrigin);
    for (const hostileOrigin of [
      'http://signer.desk.example',
      'https://signer.desk.example/path',
      'https://collectorcrypt.com',
      'https://*',
      'https://*.desk.example',
      'https://foo*bar.desk.example',
      'https://%2A',
    ]) {
      expect(() => parseTrustedSignerOrigin(hostileOrigin)).toThrow();
    }
    expect(() =>
      parseTrustedSignerOrigin('http://127.0.0.1:4173', { allowDevelopmentLoopback: true }),
    ).not.toThrow();
    expect(() =>
      parseTrustedSignerOrigin('http://localhost:4173', { allowDevelopmentLoopback: true }),
    ).toThrow();
  });

  it('puts only public extension identity and the random capability in the fragment', () => {
    const launch = new URL(trustedSignerLaunchUrl({ signerOrigin, extensionId, capability }));
    expect(launch.origin).toBe(signerOrigin);
    expect(launch.pathname).toBe('/extension-wallet/v1/');
    expect(launch.search).toBe('');
    expect(new URLSearchParams(launch.hash.slice(1))).toEqual(
      new URLSearchParams({ extension: extensionId, capability }),
    );
  });

  it('round-trips only the exact canonical launch fragment', () => {
    const launch = new URL(trustedSignerLaunchUrl({ signerOrigin, extensionId, capability }));
    expect(parseTrustedSignerLaunchFragment(launch.hash)).toEqual({ extensionId, capability });

    for (const noncanonical of [
      '',
      '#',
      `extension=${extensionId}&capability=${capability}`,
      `#capability=${capability}&extension=${extensionId}`,
      `#extension=${extensionId}&capability=${capability}&extra=1`,
      `#extension=${extensionId}&extension=${extensionId}&capability=${capability}`,
      `#extension=${extensionId}&capability=${capability}&capability=${capability}`,
      `#extension=%61${extensionId.slice(1)}&capability=${capability}`,
      `#extension=${extensionId}&capability=%41${capability.slice(1)}`,
      `#extension=${extensionId}&capability=${capability}&`,
      `#extension=${extensionId}&capability=${capability}${'A'.repeat(256)}`,
    ]) {
      expect(() => parseTrustedSignerLaunchFragment(noncanonical)).toThrow();
    }
  });

  it('binds launch and resume messages to their exact top-level Chrome documents', async () => {
    const resumeDigestHex = await trustedSignerResumeDigest(capability);
    const launchSender = {
      origin: signerOrigin,
      url: trustedSignerLaunchUrl({ signerOrigin, extensionId, capability }),
      tabId: 91,
      documentId: 'launch-document-1',
      frameId: 0,
      documentLifecycle: 'active',
    };
    expect(
      normalizeTrustedSignerLaunchSender(launchSender, {
        signerOrigin,
        tabId: 91,
        extensionId,
        capability,
      }),
    ).toEqual({
      origin: signerOrigin,
      pathname: '/extension-wallet/v1/',
      tabId: 91,
      documentId: 'launch-document-1',
      frameId: 0,
      documentLifecycle: 'active',
    });

    const resumeUrl = trustedSignerResumeUrl({
      signerOrigin,
      extensionId,
      resumeDigestHex,
    });
    expect(parseTrustedSignerResumeFragment(new URL(resumeUrl).hash)).toEqual({
      extensionId,
      resumeDigestHex,
    });
    const sender = {
      ...launchSender,
      url: resumeUrl,
      documentId: 'signer-document-1',
    };
    expect(
      normalizeTrustedSignerSender(sender, {
        signerOrigin,
        tabId: 91,
        extensionId,
        resumeDigestHex,
      }),
    ).toEqual({
      origin: signerOrigin,
      pathname: TRUSTED_SIGNER_RESUME_PATH,
      tabId: 91,
      documentId: 'signer-document-1',
      frameId: 0,
      documentLifecycle: 'active',
    });
    for (const hostile of [
      { ...sender, origin: 'https://collectorcrypt.com' },
      { ...sender, url: `https://attacker.example${TRUSTED_SIGNER_RESUME_PATH}` },
      { ...sender, url: `${signerOrigin}/other/` },
      { ...sender, url: `${signerOrigin}/extension-wallet/v1/%72esume/` },
      { ...sender, url: `${signerOrigin}${TRUSTED_SIGNER_RESUME_PATH}?request=leak` },
      { ...sender, url: `${signerOrigin}${TRUSTED_SIGNER_RESUME_PATH}?` },
      { ...sender, url: `${signerOrigin}${TRUSTED_SIGNER_RESUME_PATH}#` },
      { ...sender, url: trustedSignerLaunchUrl({ signerOrigin, extensionId, capability }) },
      { ...sender, tabId: 92 },
      { ...sender, documentId: 'replacement-document' },
      { ...sender, frameId: 3 },
      { ...sender, documentLifecycle: 'prerender' },
    ]) {
      expect(() =>
        normalizeTrustedSignerSender(hostile, {
          signerOrigin,
          tabId: 91,
          extensionId,
          resumeDigestHex,
          documentId: 'signer-document-1',
        }),
      ).toThrow();
    }

    expect(TRUSTED_SIGNER_PATH).not.toBe(TRUSTED_SIGNER_RESUME_PATH);
  });
});

describe('trusted signer request binding', () => {
  it('authenticates the complete command, exact payload, origin, extension, and TTL', async () => {
    const request = await createTrustedSignerRequest(await signMessageBody());
    await expect(
      validateTrustedSignerRequest(request, {
        nowMs: nowMs + 1_000,
        signerOrigin,
        extensionId,
      }),
    ).resolves.toEqual(request);

    await expect(
      validateTrustedSignerRequest(
        {
          ...request,
          body: { ...request.body, expectedAddress: 'Vote111111111111111111111111111111111111111' },
        },
        { nowMs: nowMs + 1_000, signerOrigin, extensionId },
      ),
    ).rejects.toThrow(/digest/u);
    await expect(
      validateTrustedSignerRequest(request, {
        nowMs: nowMs + 60_000,
        signerOrigin,
        extensionId,
      }),
    ).rejects.toThrow(/validity/u);
    await expect(
      validateTrustedSignerRequest(request, {
        nowMs: nowMs + 1_000,
        signerOrigin: 'https://other.desk.example',
        extensionId,
      }),
    ).rejects.toThrow(/different origin/u);
  });

  it('rejects a payload whose claimed digest is stale before request creation', async () => {
    const body = await signMessageBody({
      messageBase64: bytesToBase64(new TextEncoder().encode('substituted-message')),
    });
    await expect(createTrustedSignerRequest(body)).rejects.toThrow(/payload digest/u);
  });
});

describe('trusted signer external response envelopes', () => {
  it('requires the claimed revision gate on prompt-start messages', async () => {
    const request = await createTrustedSignerRequest(await signMessageBody());
    const promptStarted = {
      protocol: 'desk-trusted-wallet' as const,
      version: 1 as const,
      type: 'TRUSTED_SIGNER_PROMPT_STARTED' as const,
      expectedRevision: 2 as const,
      capability,
      claimId: 'B'.repeat(43),
      requestId: request.body.requestId,
      requestDigestHex: request.requestDigestHex,
    };

    expect(TrustedSignerExternalMessageSchema.parse(promptStarted)).toEqual(promptStarted);
    expect(() =>
      TrustedSignerExternalMessageSchema.parse({ ...promptStarted, expectedRevision: 1 }),
    ).toThrow();
    const missingRevision: Partial<typeof promptStarted> = { ...promptStarted };
    delete missingRevision.expectedRevision;
    expect(() => TrustedSignerExternalMessageSchema.parse(missingRevision)).toThrow();
  });

  it('strictly binds a claimed request and transition acknowledgements', async () => {
    const request = await createTrustedSignerRequest(await signMessageBody());
    const claimed = {
      protocol: 'desk-trusted-wallet' as const,
      version: 1 as const,
      type: 'TRUSTED_SIGNER_CLAIMED' as const,
      ok: true as const,
      capability,
      claimId: 'B'.repeat(43),
      revision: 2,
      request,
    };
    expect(TrustedSignerClaimedResponseSchema.parse(claimed)).toEqual(claimed);
    expect(TrustedSignerExternalResponseSchema.parse(claimed)).toEqual(claimed);
    expect(() => TrustedSignerExternalResponseSchema.parse({ ...claimed, revision: 1 })).toThrow();
    expect(() =>
      TrustedSignerExternalResponseSchema.parse({
        ...claimed,
        capability: 'C'.repeat(43),
      }),
    ).toThrow(/differs from its exact request/u);
    expect(() =>
      TrustedSignerExternalResponseSchema.parse({ ...claimed, leakedDetail: 'never echo errors' }),
    ).toThrow();

    const correlation = {
      protocol: 'desk-trusted-wallet' as const,
      version: 1 as const,
      ok: true as const,
      capability,
      claimId: claimed.claimId,
      requestId: request.body.requestId,
      requestDigestHex: request.requestDigestHex,
      revision: 4,
    };
    const promptStartedAck = {
      ...correlation,
      type: 'TRUSTED_SIGNER_PROMPT_STARTED_ACK' as const,
      revision: 3 as const,
      receipt: {
        promptStartedAtMs: request.body.issuedAtMs + 1,
        authorizedAtMs: request.body.issuedAtMs + 2,
        providerExpiresAtMs: request.body.expiresAtMs,
      },
    };
    expect(TrustedSignerExternalResponseSchema.parse(promptStartedAck)).toEqual(promptStartedAck);
    expect(() =>
      TrustedSignerExternalResponseSchema.parse({ ...promptStartedAck, revision: 2 }),
    ).toThrow();
    for (const type of ['TRUSTED_SIGNER_COMPLETE_ACK', 'TRUSTED_SIGNER_CANCEL_ACK'] as const) {
      expect(TrustedSignerExternalResponseSchema.parse({ ...correlation, type })).toEqual({
        ...correlation,
        type,
      });
    }

    for (const receipt of [
      {
        ...promptStartedAck.receipt,
        promptStartedAtMs: promptStartedAck.receipt.authorizedAtMs + 1,
      },
      {
        ...promptStartedAck.receipt,
        providerExpiresAtMs: promptStartedAck.receipt.authorizedAtMs,
      },
      { ...promptStartedAck.receipt, extra: true },
    ]) {
      expect(() =>
        TrustedSignerExternalResponseSchema.parse({ ...promptStartedAck, receipt }),
      ).toThrow();
    }
  });

  it('exposes only a closed generic error code set', () => {
    const error = {
      protocol: 'desk-trusted-wallet' as const,
      version: 1 as const,
      type: 'TRUSTED_SIGNER_ERROR' as const,
      ok: false as const,
      code: 'PERSISTENCE_FAILED' as const,
    };
    expect(TrustedSignerExternalResponseSchema.parse(error)).toEqual(error);
    expect(() =>
      TrustedSignerExternalResponseSchema.parse({ ...error, message: 'storage internals' }),
    ).toThrow();
    expect(() =>
      TrustedSignerExternalResponseSchema.parse({ ...error, code: 'RETRY_WALLET_PROMPT' }),
    ).toThrow();
  });
});
