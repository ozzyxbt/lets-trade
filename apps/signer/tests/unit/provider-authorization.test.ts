import {
  createTrustedSignerRequest,
  TRUSTED_SIGNER_PROTOCOL,
  TRUSTED_SIGNER_PROTOCOL_VERSION,
  trustedSignerResumeDigest,
  type TrustedSignerRequest,
} from '@desk/wallet-transport';
import { describe, expect, it } from 'vitest';

import {
  invokeWithTrustedSignerProviderPermit,
  type TrustedSignerBootstrapDocumentGuard,
  type TrustedSignerDocumentScope,
  type TrustedSignerProviderPermit,
} from '../../src/provider-authorization';
import { resumeTrustedSignerRequest, type ExternalMessageSender } from '../../src/signer-client';

const SIGNER_ORIGIN = 'https://signer.desk.example';
const EXTENSION_ID = 'a'.repeat(32);
const CAPABILITY = 'A'.repeat(43);
const CLAIM_ID = 'C'.repeat(43);
const REQUEST_ID = '11111111-1111-4111-8111-111111111111';
const ADDRESS = '11111111111111111111111111111111';
const MESSAGE_BASE64 = 'aGVsbG8=';
const MESSAGE_DIGEST = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824';

type MutableDocument = {
  visibilityState: string;
  focused: boolean;
  hasFocus(): boolean;
  addEventListener(type: string, listener: (event: Event) => void): void;
};

type MutableDocumentScope = TrustedSignerDocumentScope & {
  document: MutableDocument;
  history: { state: unknown };
  location: {
    hash: string;
    href: string;
    origin: string;
    pathname: string;
    search: string;
  };
};

function documentScope(): {
  scope: MutableDocumentScope;
  emitDocument(type: string): void;
  emitWindow(type: string, event?: Event): void;
} {
  const documentListeners = new Map<string, Array<(event: Event) => void>>();
  const windowListeners = new Map<string, Array<(event: Event) => void>>();
  const document: MutableDocument = {
    visibilityState: 'visible',
    focused: true,
    hasFocus() {
      return this.focused;
    },
    addEventListener(type, listener) {
      documentListeners.set(type, [...(documentListeners.get(type) ?? []), listener]);
    },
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
    addEventListener(type: string, listener: (event: Event) => void) {
      windowListeners.set(type, [...(windowListeners.get(type) ?? []), listener]);
    },
  } as unknown as MutableDocumentScope;
  Object.assign(scope, { self: scope, top: scope });
  return {
    scope,
    emitDocument(type) {
      for (const listener of documentListeners.get(type) ?? []) listener(new Event(type));
    },
    emitWindow(type, event = new Event(type)) {
      for (const listener of windowListeners.get(type) ?? []) listener(event);
    },
  };
}

function bootstrapDocumentGuard(
  scope: TrustedSignerDocumentScope,
  isInvalidated: () => boolean = () => false,
): TrustedSignerBootstrapDocumentGuard {
  return Object.freeze({ documentIdentity: scope.document, isInvalidated });
}

async function request(operation: 'connect' | 'signMessage' = 'signMessage') {
  const common = {
    protocol: TRUSTED_SIGNER_PROTOCOL,
    version: TRUSTED_SIGNER_PROTOCOL_VERSION,
    requestId: REQUEST_ID,
    capability: CAPABILITY,
    issuedAtMs: 1_000,
    expiresAtMs: 10_000,
    context: {
      extensionId: EXTENSION_ID,
      signerOrigin: SIGNER_ORIGIN,
      signerPath: '/extension-wallet/v1/' as const,
      marketplaceOrigin: 'https://collectorcrypt.com' as const,
      marketplaceRouteKey: 'https://collectorcrypt.com/assets/solana/example',
      marketplaceDocumentId: 'marketplace-document',
      targetMint: ADDRESS,
      chain: 'solana:localnet' as const,
    },
  };
  if (operation === 'connect') {
    return createTrustedSignerRequest({
      ...common,
      operation,
      recoveryExpiresAtMs: 10_000,
      expectedAddress: null,
      reviewAction: 'wallet_discovery',
    });
  }
  return createTrustedSignerRequest({
    ...common,
    operation,
    recoveryExpiresAtMs: 20_000,
    expectedAddress: ADDRESS,
    reviewAction: 'offer',
    messageBase64: MESSAGE_BASE64,
    payloadDigestHex: MESSAGE_DIGEST,
  });
}

function claimedResponse(exactRequest: TrustedSignerRequest): unknown {
  return {
    protocol: TRUSTED_SIGNER_PROTOCOL,
    version: TRUSTED_SIGNER_PROTOCOL_VERSION,
    type: 'TRUSTED_SIGNER_CLAIMED',
    ok: true,
    capability: CAPABILITY,
    claimId: CLAIM_ID,
    revision: 2,
    request: exactRequest,
  };
}

function promptStartedAck(
  exactRequest: TrustedSignerRequest,
  overrides: Record<string, unknown> = {},
): unknown {
  return {
    protocol: TRUSTED_SIGNER_PROTOCOL,
    version: TRUSTED_SIGNER_PROTOCOL_VERSION,
    type: 'TRUSTED_SIGNER_PROMPT_STARTED_ACK',
    ok: true,
    capability: CAPABILITY,
    claimId: CLAIM_ID,
    requestId: REQUEST_ID,
    requestDigestHex: exactRequest.requestDigestHex,
    revision: 3,
    receipt: {
      promptStartedAtMs: 2_100,
      authorizedAtMs: 2_200,
      providerExpiresAtMs: 9_000,
    },
    ...overrides,
  };
}

async function harness(
  input: {
    exactRequest?: TrustedSignerRequest;
    promptResponse?: unknown | (() => Promise<unknown>);
  } = {},
) {
  const exactRequest = input.exactRequest ?? (await request());
  const resumeDigestHex = await trustedSignerResumeDigest(CAPABILITY);
  const page = documentScope();
  const messages: unknown[] = [];
  let nowMs = 2_000;
  const sendExternal: ExternalMessageSender = async (_extensionId, message) => {
    messages.push(message);
    if ((message as { type?: unknown }).type === 'TRUSTED_SIGNER_RESUME') {
      return claimedResponse(exactRequest);
    }
    nowMs = 2_300;
    return typeof input.promptResponse === 'function'
      ? input.promptResponse()
      : (input.promptResponse ?? promptStartedAck(exactRequest));
  };
  const resumed = await resumeTrustedSignerRequest({
    bootstrapDocumentGuard: bootstrapDocumentGuard(page.scope),
    capturedHash: `#extension=${EXTENSION_ID}&resume=${resumeDigestHex}`,
    signerOrigin: SIGNER_ORIGIN,
    now: () => nowMs,
    documentScope: page.scope,
    sendExternal,
  });
  return {
    exactRequest,
    messages,
    page,
    resumed,
    setNow(value: number) {
      nowMs = value;
    },
  };
}

describe('trusted signer provider authorization', () => {
  it('moves exact claimed rev2 to one rev3 ACK and enters the provider synchronously', async () => {
    const test = await harness();
    const first = test.resumed.requestProviderPromptPermit();
    const concurrent = test.resumed.requestProviderPromptPermit();
    await expect(concurrent).rejects.toThrow('Trusted signer request unavailable');
    const permit = await first;

    expect(test.messages).toHaveLength(2);
    expect(test.messages[1]).toEqual({
      protocol: TRUSTED_SIGNER_PROTOCOL,
      version: TRUSTED_SIGNER_PROTOCOL_VERSION,
      type: 'TRUSTED_SIGNER_PROMPT_STARTED',
      capability: CAPABILITY,
      requestId: REQUEST_ID,
      requestDigestHex: test.exactRequest.requestDigestHex,
      claimId: CLAIM_ID,
      expectedRevision: 2,
    });

    let providerEntered = false;
    const providerResult = Promise.resolve('signed');
    const returned = invokeWithTrustedSignerProviderPermit(permit, (command) => {
      providerEntered = true;
      expect(command).toEqual({
        operation: 'signMessage',
        expectedAddress: ADDRESS,
        messageBase64: MESSAGE_BASE64,
      });
      expect(JSON.stringify(command)).not.toContain(CAPABILITY);
      expect(JSON.stringify(command)).not.toContain(CLAIM_ID);
      return providerResult;
    });
    expect(providerEntered).toBe(true);
    expect(returned).toBe(providerResult);
    await expect(returned).resolves.toBe('signed');
    expect(() => invokeWithTrustedSignerProviderPermit(permit, () => 'again')).toThrow(
      'Trusted signer request unavailable',
    );
  });

  it('rejects forged, cloned, and serialized permits', async () => {
    const test = await harness();
    const permit = await test.resumed.requestProviderPromptPermit();
    const clone = { ...permit } as TrustedSignerProviderPermit;
    const structuredClonePermit = structuredClone(permit) as TrustedSignerProviderPermit;
    const proxy = new Proxy(permit, {}) as TrustedSignerProviderPermit;
    const serialized = JSON.parse(JSON.stringify(permit)) as TrustedSignerProviderPermit;

    for (const forged of [
      {},
      clone,
      structuredClonePermit,
      proxy,
      serialized,
    ] as TrustedSignerProviderPermit[]) {
      expect(() => invokeWithTrustedSignerProviderPermit(forged, () => 'signed')).toThrow(
        'Trusted signer request unavailable',
      );
    }
    expect(invokeWithTrustedSignerProviderPermit(permit, () => 'signed')).toBe('signed');
  });

  it('burns the permit before a provider throw and before failed final checks', async () => {
    const throwing = await harness();
    const throwingPermit = await throwing.resumed.requestProviderPromptPermit();
    expect(() =>
      invokeWithTrustedSignerProviderPermit(throwingPermit, () => {
        throw new Error('provider failed');
      }),
    ).toThrow('provider failed');
    expect(() => invokeWithTrustedSignerProviderPermit(throwingPermit, () => 'again')).toThrow(
      'Trusted signer request unavailable',
    );

    const rejecting = await harness();
    const rejectingPermit = await rejecting.resumed.requestProviderPromptPermit();
    const providerRejection = Promise.reject(new Error('provider rejected'));
    const returned = invokeWithTrustedSignerProviderPermit(
      rejectingPermit,
      () => providerRejection,
    );
    await expect(returned).rejects.toThrow('provider rejected');
    expect(() => invokeWithTrustedSignerProviderPermit(rejectingPermit, () => 'again')).toThrow(
      'Trusted signer request unavailable',
    );

    const expired = await harness();
    const expiredPermit = await expired.resumed.requestProviderPromptPermit();
    expired.setNow(9_000);
    expect(() => invokeWithTrustedSignerProviderPermit(expiredPermit, () => 'late')).toThrow(
      'Trusted signer request unavailable',
    );
    expired.setNow(8_999);
    expect(() => invokeWithTrustedSignerProviderPermit(expiredPermit, () => 'retry')).toThrow(
      'Trusted signer request unavailable',
    );
  });

  it('fails closed when the clean focused top-level document changes at any boundary', async () => {
    const beforeSend = await harness();
    beforeSend.page.scope.document.focused = false;
    await expect(beforeSend.resumed.requestProviderPromptPermit()).rejects.toThrow(
      'Trusted signer request unavailable',
    );
    expect(beforeSend.messages).toHaveLength(1);

    let releaseAck!: (value: unknown) => void;
    const pendingAck = new Promise<unknown>((resolve) => {
      releaseAck = resolve;
    });
    const duringAck = await harness({ promptResponse: () => pendingAck });
    const waiting = duringAck.resumed.requestProviderPromptPermit();
    duringAck.page.scope.document.visibilityState = 'hidden';
    duringAck.page.emitDocument('visibilitychange');
    releaseAck(promptStartedAck(duringAck.exactRequest));
    await expect(waiting).rejects.toThrow('Trusted signer request unavailable');

    const beforeProvider = await harness();
    const permit = await beforeProvider.resumed.requestProviderPromptPermit();
    beforeProvider.page.emitWindow('pagehide');
    expect(() => invokeWithTrustedSignerProviderPermit(permit, () => 'signed')).toThrow(
      'Trusted signer request unavailable',
    );
  });

  it('captures lifecycle invalidation before the RESUME response can arrive', async () => {
    const exactRequest = await request();
    const resumeDigestHex = await trustedSignerResumeDigest(CAPABILITY);
    const page = documentScope();
    const messages: unknown[] = [];
    let releaseResume!: (value: unknown) => void;
    const pendingResume = new Promise<unknown>((resolve) => {
      releaseResume = resolve;
    });
    const sendExternal: ExternalMessageSender = (_extensionId, message) => {
      messages.push(message);
      return pendingResume;
    };

    const resuming = resumeTrustedSignerRequest({
      bootstrapDocumentGuard: bootstrapDocumentGuard(page.scope),
      capturedHash: `#extension=${EXTENSION_ID}&resume=${resumeDigestHex}`,
      signerOrigin: SIGNER_ORIGIN,
      now: () => 2_000,
      documentScope: page.scope,
      sendExternal,
    });
    expect(messages).toHaveLength(1);
    page.emitWindow('pagehide');
    page.emitWindow('pageshow', { type: 'pageshow', persisted: true } as unknown as Event);
    page.scope.document.visibilityState = 'visible';
    page.scope.document.focused = true;
    releaseResume(claimedResponse(exactRequest));

    await expect(resuming).rejects.toThrow('Trusted signer request unavailable');
    expect(messages).toHaveLength(1);
  });

  it('rejects an invalid bootstrap document guard before external messaging', async () => {
    const resumeDigestHex = await trustedSignerResumeDigest(CAPABILITY);
    for (const createGuard of [
      (page: MutableDocumentScope) => bootstrapDocumentGuard(page, () => true),
      (_page: MutableDocumentScope) =>
        Object.freeze({ documentIdentity: {}, isInvalidated: () => false }),
      (page: MutableDocumentScope) => ({
        documentIdentity: page.document,
        isInvalidated: () => false,
      }),
      (page: MutableDocumentScope) =>
        bootstrapDocumentGuard(page, () => {
          throw new Error('guard unavailable');
        }),
    ]) {
      const page = documentScope();
      const messages: unknown[] = [];
      await expect(
        resumeTrustedSignerRequest({
          bootstrapDocumentGuard: createGuard(page.scope),
          capturedHash: `#extension=${EXTENSION_ID}&resume=${resumeDigestHex}`,
          signerOrigin: SIGNER_ORIGIN,
          now: () => 2_000,
          documentScope: page.scope,
          sendExternal: (_extensionId, message) => {
            messages.push(message);
            return Promise.reject(new Error('must not send'));
          },
        }),
      ).rejects.toThrow('Trusted signer request unavailable');
      expect(messages).toHaveLength(0);
    }
  });

  it('rejects opener, frame, blur, and freeze state before sending a prompt', async () => {
    const opener = await harness();
    Object.assign(opener.page.scope, { opener: {} });
    await expect(opener.resumed.requestProviderPromptPermit()).rejects.toThrow(
      'Trusted signer request unavailable',
    );
    expect(opener.messages).toHaveLength(1);

    const framed = await harness();
    Object.assign(framed.page.scope, { top: {} });
    await expect(framed.resumed.requestProviderPromptPermit()).rejects.toThrow(
      'Trusted signer request unavailable',
    );
    expect(framed.messages).toHaveLength(1);

    const blurred = await harness();
    blurred.page.emitWindow('blur');
    await expect(blurred.resumed.requestProviderPromptPermit()).rejects.toThrow(
      'Trusted signer request unavailable',
    );
    expect(blurred.messages).toHaveLength(1);

    const frozen = await harness();
    frozen.page.emitDocument('freeze');
    await expect(frozen.resumed.requestProviderPromptPermit()).rejects.toThrow(
      'Trusted signer request unavailable',
    );
    expect(frozen.messages).toHaveLength(1);
  });

  it('invalidates a BFCache-restored document even when its URL and focus become clean again', async () => {
    const test = await harness();
    const permit = await test.resumed.requestProviderPromptPermit();
    test.page.emitWindow('pagehide');
    test.page.emitWindow('pageshow', Object.assign(new Event('pageshow'), { persisted: true }));
    test.page.scope.document.visibilityState = 'visible';
    test.page.scope.document.focused = true;
    expect(() => invokeWithTrustedSignerProviderPermit(permit, () => 'signed')).toThrow(
      'Trusted signer request unavailable',
    );
  });

  it('rejects malformed correlation, revision, receipt, rollback, and inclusive expiry', async () => {
    const exactRequest = await request();
    const cases: unknown[] = [
      promptStartedAck(exactRequest, { protocol: 'other.protocol' }),
      promptStartedAck(exactRequest, { version: 2 }),
      promptStartedAck(exactRequest, { type: 'TRUSTED_SIGNER_CLAIMED' }),
      promptStartedAck(exactRequest, { ok: false }),
      promptStartedAck(exactRequest, { revision: 2 }),
      promptStartedAck(exactRequest, { capability: 'B'.repeat(43) }),
      promptStartedAck(exactRequest, { claimId: 'D'.repeat(43) }),
      promptStartedAck(exactRequest, { requestId: '22222222-2222-4222-8222-222222222222' }),
      promptStartedAck(exactRequest, { requestDigestHex: '0'.repeat(64) }),
      promptStartedAck(exactRequest, { receipt: undefined }),
      promptStartedAck(exactRequest, { extra: true }),
      promptStartedAck(exactRequest, {
        receipt: {
          promptStartedAtMs: 1_999,
          authorizedAtMs: 2_200,
          providerExpiresAtMs: 9_000,
        },
      }),
      promptStartedAck(exactRequest, {
        receipt: {
          promptStartedAtMs: 2_100,
          authorizedAtMs: 2_301,
          providerExpiresAtMs: 9_000,
        },
      }),
      promptStartedAck(exactRequest, {
        receipt: {
          promptStartedAtMs: 2_100,
          authorizedAtMs: 2_200,
          providerExpiresAtMs: 10_001,
        },
      }),
      promptStartedAck(exactRequest, {
        receipt: {
          promptStartedAtMs: 2_200,
          authorizedAtMs: 2_100,
          providerExpiresAtMs: 9_000,
        },
      }),
      promptStartedAck(exactRequest, {
        receipt: {
          promptStartedAtMs: 2_100,
          authorizedAtMs: 2_200,
          providerExpiresAtMs: 9_000,
          extra: true,
        },
      }),
    ];

    for (const promptResponse of cases) {
      const test = await harness({ exactRequest, promptResponse });
      await expect(test.resumed.requestProviderPromptPermit()).rejects.toThrow(
        'Trusted signer request unavailable',
      );
      expect(test.messages).toHaveLength(2);
    }

    const atExpiry = await harness({
      exactRequest,
      promptResponse: promptStartedAck(exactRequest, {
        receipt: {
          promptStartedAtMs: 2_100,
          authorizedAtMs: 2_200,
          providerExpiresAtMs: 2_300,
        },
      }),
    });
    await expect(atExpiry.resumed.requestProviderPromptPermit()).rejects.toThrow(
      'Trusted signer request unavailable',
    );

    const inclusiveLowerBounds = await harness({
      exactRequest,
      promptResponse: promptStartedAck(exactRequest, {
        receipt: {
          promptStartedAtMs: 2_000,
          authorizedAtMs: 2_000,
          providerExpiresAtMs: 10_000,
        },
      }),
    });
    const permit = await inclusiveLowerBounds.resumed.requestProviderPromptPermit();
    expect(invokeWithTrustedSignerProviderPermit(permit, () => 'signed')).toBe('signed');
  });

  it('rejects clock rollback before prompt dispatch and after ACK receipt', async () => {
    const beforePrompt = await harness();
    beforePrompt.setNow(1_999);
    await expect(beforePrompt.resumed.requestProviderPromptPermit()).rejects.toThrow(
      'Trusted signer request unavailable',
    );
    expect(beforePrompt.messages).toHaveLength(1);

    const beforeProvider = await harness();
    const permit = await beforeProvider.resumed.requestProviderPromptPermit();
    beforeProvider.setNow(2_299);
    expect(() => invokeWithTrustedSignerProviderPermit(permit, () => 'signed')).toThrow(
      'Trusted signer request unavailable',
    );
    beforeProvider.setNow(2_300);
    expect(() => invokeWithTrustedSignerProviderPermit(permit, () => 'retry')).toThrow(
      'Trusted signer request unavailable',
    );
  });

  it('rejects clock rollback while validating the claimed request', async () => {
    const exactRequest = await request();
    const resumeDigestHex = await trustedSignerResumeDigest(CAPABILITY);
    const samples = [2_000, 1_999];
    const page = documentScope();
    const messages: unknown[] = [];
    await expect(
      resumeTrustedSignerRequest({
        bootstrapDocumentGuard: bootstrapDocumentGuard(page.scope),
        capturedHash: `#extension=${EXTENSION_ID}&resume=${resumeDigestHex}`,
        signerOrigin: SIGNER_ORIGIN,
        now: () => samples.shift() ?? 1_999,
        documentScope: page.scope,
        sendExternal: (_extensionId, message) => {
          messages.push(message);
          return Promise.resolve(claimedResponse(exactRequest));
        },
      }),
    ).rejects.toThrow('Trusted signer request unavailable');
    expect(messages).toHaveLength(1);
  });

  it('does not send an authorizing prompt for connect or after request expiry', async () => {
    const discovery = await harness({ exactRequest: await request('connect') });
    await expect(discovery.resumed.requestProviderPromptPermit()).rejects.toThrow(
      'Trusted signer request unavailable',
    );
    expect(discovery.messages).toHaveLength(1);

    const expired = await harness();
    expired.setNow(10_000);
    await expect(expired.resumed.requestProviderPromptPermit()).rejects.toThrow(
      'Trusted signer request unavailable',
    );
    expect(expired.messages).toHaveLength(1);
  });

  it('burns one prompt attempt when the external response is lost or rejects', async () => {
    const test = await harness({
      promptResponse: () => Promise.reject(new Error('response lost')),
    });
    await expect(test.resumed.requestProviderPromptPermit()).rejects.toThrow(
      'Trusted signer request unavailable',
    );
    await expect(test.resumed.requestProviderPromptPermit()).rejects.toThrow(
      'Trusted signer request unavailable',
    );
    expect(test.messages).toHaveLength(2);

    const exactRequest = await request();
    const resumeDigestHex = await trustedSignerResumeDigest(CAPABILITY);
    const page = documentScope();
    const messages: unknown[] = [];
    const sendExternal: ExternalMessageSender = (_extensionId, message) => {
      messages.push(message);
      if ((message as { type?: unknown }).type === 'TRUSTED_SIGNER_RESUME') {
        return Promise.resolve(claimedResponse(exactRequest));
      }
      throw new Error('synchronous dispatch failure');
    };
    const resumed = await resumeTrustedSignerRequest({
      bootstrapDocumentGuard: bootstrapDocumentGuard(page.scope),
      capturedHash: `#extension=${EXTENSION_ID}&resume=${resumeDigestHex}`,
      signerOrigin: SIGNER_ORIGIN,
      now: () => 2_000,
      documentScope: page.scope,
      sendExternal,
    });
    await expect(resumed.requestProviderPromptPermit()).rejects.toThrow(
      'Trusted signer request unavailable',
    );
    await expect(resumed.requestProviderPromptPermit()).rejects.toThrow(
      'Trusted signer request unavailable',
    );
    expect(messages).toHaveLength(2);
  });
});
