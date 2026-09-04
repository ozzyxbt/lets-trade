import {
  createTrustedSignerRequest,
  TRUSTED_SIGNER_PROTOCOL,
  TRUSTED_SIGNER_PROTOCOL_VERSION,
  type TrustedSignerRequest,
} from '@desk/wallet-transport';
import { describe, expect, it, vi } from 'vitest';

import {
  createChromeExternalMessageSender,
  resumeTrustedSignerRequest,
  type ExternalMessageSender,
  type TrustedSignerBootstrapDocumentGuard,
  type TrustedSignerDocumentScope,
} from '../../src/signer-client';

const SIGNER_ORIGIN = 'https://signer.desk.example';
const EXTENSION_ID = 'a'.repeat(32);
const CAPABILITY = 'A'.repeat(43);
const RESUME_DIGEST = '0f007385b6f9d4b7eeb2748605afe1a984a0a3bfa3f014d09e2a784ce9e5cd1a';
const CLAIM_ID = 'C'.repeat(43);
const REQUEST_ID = '11111111-1111-4111-8111-111111111111';
const ADDRESS = '11111111111111111111111111111111';
const MESSAGE_BASE64 = 'aGVsbG8=';
const MESSAGE_DIGEST = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824';
const NOW_MS = 2_000;
const RESUME_HASH = `#extension=${EXTENSION_ID}&resume=${RESUME_DIGEST}`;

function documentScope(): TrustedSignerDocumentScope {
  const document = {
    visibilityState: 'visible',
    hasFocus: () => true,
    addEventListener: () => undefined,
  };
  const scope = {
    document,
    history: { state: null },
    location: {
      hash: '',
      href: `${SIGNER_ORIGIN}/extension-wallet/v1/resume/`,
      origin: SIGNER_ORIGIN,
      pathname: '/extension-wallet/v1/resume/',
      search: '',
    },
    opener: null,
    self: null,
    top: null,
    addEventListener: () => undefined,
  };
  Object.assign(scope, { self: scope, top: scope });
  return scope;
}

function documentContext(): Readonly<{
  bootstrapDocumentGuard: TrustedSignerBootstrapDocumentGuard;
  documentScope: TrustedSignerDocumentScope;
}> {
  const scope = documentScope();
  return {
    bootstrapDocumentGuard: Object.freeze({
      documentIdentity: scope.document,
      isInvalidated: () => false,
    }),
    documentScope: scope,
  };
}

async function request(): Promise<TrustedSignerRequest> {
  return createTrustedSignerRequest({
    protocol: TRUSTED_SIGNER_PROTOCOL,
    version: TRUSTED_SIGNER_PROTOCOL_VERSION,
    operation: 'signMessage',
    requestId: REQUEST_ID,
    capability: CAPABILITY,
    issuedAtMs: 1_000,
    expiresAtMs: 10_000,
    recoveryExpiresAtMs: 20_000,
    expectedAddress: ADDRESS,
    reviewAction: 'offer',
    messageBase64: MESSAGE_BASE64,
    payloadDigestHex: MESSAGE_DIGEST,
    context: {
      extensionId: EXTENSION_ID,
      signerOrigin: SIGNER_ORIGIN,
      signerPath: '/extension-wallet/v1/',
      marketplaceOrigin: 'https://collectorcrypt.com',
      marketplaceRouteKey: 'https://collectorcrypt.com/assets/solana/example',
      marketplaceDocumentId: 'marketplace-document',
      targetMint: ADDRESS,
      chain: 'solana:localnet',
    },
  });
}

async function claimedResponse(overrides: Record<string, unknown> = {}): Promise<unknown> {
  return {
    protocol: TRUSTED_SIGNER_PROTOCOL,
    version: TRUSTED_SIGNER_PROTOCOL_VERSION,
    type: 'TRUSTED_SIGNER_CLAIMED',
    ok: true,
    capability: CAPABILITY,
    claimId: CLAIM_ID,
    revision: 2,
    request: await request(),
    ...overrides,
  };
}

describe('inert trusted signer client', () => {
  it('sends one capabilityless RESUME and returns only safe metadata after validation', async () => {
    const calls: Array<{ extensionId: string; message: unknown }> = [];
    const sendExternal: ExternalMessageSender = async (extensionId, message) => {
      calls.push({ extensionId, message });
      return claimedResponse();
    };

    const resumed = await resumeTrustedSignerRequest({
      capturedHash: RESUME_HASH,
      signerOrigin: SIGNER_ORIGIN,
      now: () => NOW_MS,
      ...documentContext(),
      sendExternal,
    });

    expect(calls).toEqual([
      {
        extensionId: EXTENSION_ID,
        message: {
          protocol: TRUSTED_SIGNER_PROTOCOL,
          version: TRUSTED_SIGNER_PROTOCOL_VERSION,
          type: 'TRUSTED_SIGNER_RESUME',
          resumeDigestHex: RESUME_DIGEST,
        },
      },
    ]);
    expect(resumed.metadata).toEqual({
      operation: 'signMessage',
      reviewAction: 'offer',
      chain: 'solana:localnet',
      expectedAddress: ADDRESS,
      targetMint: ADDRESS,
      expiresAtMs: 10_000,
    });
    expect(resumed.requestProviderPromptPermit).toEqual(expect.any(Function));
    const exposed = JSON.stringify(resumed);
    for (const forbidden of [CAPABILITY, CLAIM_ID, EXTENSION_ID, REQUEST_ID, MESSAGE_BASE64]) {
      expect(exposed).not.toContain(forbidden);
    }
    expect(JSON.stringify(calls)).not.toContain(CAPABILITY);
  });

  it('rejects malformed or noncanonical resume fragments before external messaging', async () => {
    const sendExternal = vi.fn<ExternalMessageSender>();
    for (const capturedHash of [
      '',
      `#resume=${RESUME_DIGEST}&extension=${EXTENSION_ID}`,
      `#extension=${EXTENSION_ID}&resume=${RESUME_DIGEST}&extra=1`,
      `#extension=${EXTENSION_ID}&resume=${RESUME_DIGEST}%41`,
      `#extension=${EXTENSION_ID}&extension=${EXTENSION_ID}&resume=${RESUME_DIGEST}`,
      `#extension=${EXTENSION_ID.toUpperCase()}&resume=${RESUME_DIGEST}`,
      `#extension=${EXTENSION_ID}&resume=${RESUME_DIGEST.toUpperCase()}`,
      `#extension=${EXTENSION_ID}&resume=${RESUME_DIGEST.slice(1)}`,
    ]) {
      await expect(
        resumeTrustedSignerRequest({
          capturedHash,
          signerOrigin: SIGNER_ORIGIN,
          now: () => NOW_MS,
          ...documentContext(),
          sendExternal,
        }),
      ).rejects.toThrow();
    }
    expect(sendExternal).not.toHaveBeenCalled();
  });

  it('fails generically for extension errors, unexpected responses, and tampered requests', async () => {
    const errorResponse = {
      protocol: TRUSTED_SIGNER_PROTOCOL,
      version: TRUSTED_SIGNER_PROTOCOL_VERSION,
      type: 'TRUSTED_SIGNER_ERROR',
      ok: false,
      code: 'CAPABILITY_UNAVAILABLE',
    };
    const exactRequest = await request();
    const responses: unknown[] = [
      errorResponse,
      { ...errorResponse, detail: CAPABILITY },
      await claimedResponse({
        request: {
          ...exactRequest,
          body: { ...exactRequest.body, expiresAtMs: 9_999 },
        },
      }),
      await claimedResponse({ capability: 'B'.repeat(43) }),
      await claimedResponse({ revision: 1 }),
    ];

    for (const response of responses) {
      await expect(
        resumeTrustedSignerRequest({
          capturedHash: RESUME_HASH,
          signerOrigin: SIGNER_ORIGIN,
          now: () => NOW_MS,
          ...documentContext(),
          sendExternal: async () => response,
        }),
      ).rejects.toThrow('Trusted signer request unavailable');
    }

    await expect(
      resumeTrustedSignerRequest({
        capturedHash: `#extension=${EXTENSION_ID}&resume=${'c'.repeat(64)}`,
        signerOrigin: SIGNER_ORIGIN,
        now: () => NOW_MS,
        ...documentContext(),
        sendExternal: async () => claimedResponse(),
      }),
    ).rejects.toThrow('Trusted signer request unavailable');
  });

  it('uses callback-form Chrome messaging and consumes lastError without exposing it', async () => {
    const calls: unknown[] = [];
    const successful = createChromeExternalMessageSender({
      chrome: {
        runtime: {
          sendMessage(
            extensionId: string,
            message: unknown,
            callback: (response: unknown) => void,
          ) {
            calls.push({ extensionId, message });
            callback({ ok: true });
          },
        },
      },
    } as never);
    await expect(successful(EXTENSION_ID, { type: 'probe' })).resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(1);

    const failing = createChromeExternalMessageSender({
      chrome: {
        runtime: {
          lastError: { message: `do not expose ${CAPABILITY}` },
          sendMessage(
            _extensionId: string,
            _message: unknown,
            callback: (response: unknown) => void,
          ) {
            callback(undefined);
          },
        },
      },
    } as never);
    await expect(failing(EXTENSION_ID, { type: 'probe' })).rejects.toThrow(
      'Trusted signer request unavailable',
    );
  });

  it('settles callback-form Chrome messaging only once', async () => {
    let lastErrorReads = 0;
    const sender = createChromeExternalMessageSender({
      chrome: {
        runtime: {
          get lastError() {
            lastErrorReads += 1;
            return undefined;
          },
          sendMessage(
            _extensionId: string,
            _message: unknown,
            callback: (response: unknown) => void,
          ) {
            callback({ sequence: 1 });
            callback({ sequence: 2 });
          },
        },
      },
    } as never);

    await expect(sender(EXTENSION_ID, { type: 'probe' })).resolves.toEqual({ sequence: 1 });
    expect(lastErrorReads).toBe(2);
  });

  it('consumes lastError even when the callback arrives after its timeout', async () => {
    vi.useFakeTimers();
    try {
      const callbacks: Array<(response: unknown) => void> = [];
      let lastErrorReads = 0;
      const sender = createChromeExternalMessageSender({
        chrome: {
          runtime: {
            get lastError() {
              lastErrorReads += 1;
              return undefined;
            },
            sendMessage(
              _extensionId: string,
              _message: unknown,
              callback: (response: unknown) => void,
            ) {
              callbacks.push(callback);
            },
          },
        },
      } as never);
      const rejection = expect(sender(EXTENSION_ID, { type: 'probe' })).rejects.toThrow(
        'Trusted signer request unavailable',
      );
      await vi.advanceTimersByTimeAsync(10_000);
      await rejection;
      callbacks[0]?.({ ok: true });
      expect(lastErrorReads).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
