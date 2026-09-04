import {
  createTrustedSignerRequest,
  TRUSTED_SIGNER_RESUME_PATH,
  trustedSignerLaunchUrl,
  trustedSignerResumeDigest,
  trustedSignerResumeUrl,
  TrustedSignerCapabilityRecordSchema,
  TrustedSignerExternalResponseSchema,
  type TrustedSignerExternalMessage,
  type TrustedSignerExternalResponse,
  type TrustedSignerRequest,
} from '@desk/wallet-transport';
import { base64ToBytes, bytesToHex, sha256 } from '@desk/domain';
import { describe, expect, it } from 'vitest';

import {
  installTrustedSignerRuntime,
  uninstallTrustedSignerRuntime,
  type TrustedSignerExternalListener,
  type TrustedSignerExternalMessageEvent,
  type TrustedSignerPromptStartedAuthorizer,
  type TrustedSignerRuntime,
} from '../../src/bridge/trusted-signer-runtime';
import {
  TRUSTED_SIGNER_SESSION_STORAGE_PREFIX,
  type TrustedSignerSessionStorageArea,
} from '../../src/bridge/trusted-signer-session-store';

const SIGNER_ORIGIN = 'https://signer.desk.example';
const EXTENSION_ID = 'a'.repeat(32);
const CAPABILITY = 'A'.repeat(43);
const CLAIM_ID = 'C'.repeat(43);
const TAB_ID = 7;
const ADDRESS = '11111111111111111111111111111111';

class MemorySessionStorage implements TrustedSignerSessionStorageArea {
  readonly values: Record<string, unknown> = {};
  accessLevelCalls = 0;
  getCalls = 0;
  failNextSet = false;
  failAccessLevel = false;
  afterSet?: (items: Record<string, unknown>) => void;

  async get(keys: string | string[] | null): Promise<Record<string, unknown>> {
    this.getCalls += 1;
    if (keys === null) return { ...this.values };
    const result: Record<string, unknown> = {};
    for (const key of typeof keys === 'string' ? [keys] : keys) {
      if (Object.prototype.hasOwnProperty.call(this.values, key)) result[key] = this.values[key];
    }
    return result;
  }

  async set(items: Record<string, unknown>): Promise<void> {
    if (this.failNextSet) {
      this.failNextSet = false;
      throw new Error('session write failed');
    }
    Object.assign(this.values, items);
    this.afterSet?.(items);
  }

  async remove(keys: string | string[]): Promise<void> {
    for (const key of typeof keys === 'string' ? [keys] : keys) delete this.values[key];
  }

  async setAccessLevel(options: { accessLevel: 'TRUSTED_CONTEXTS' }): Promise<void> {
    expect(options).toEqual({ accessLevel: 'TRUSTED_CONTEXTS' });
    this.accessLevelCalls += 1;
    if (this.failAccessLevel) throw new Error('cannot restrict storage');
  }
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

async function request(
  requestCapability = CAPABILITY,
  requestId = '11111111-1111-4111-8111-111111111111',
): Promise<TrustedSignerRequest> {
  return createTrustedSignerRequest({
    protocol: 'desk-trusted-wallet',
    version: 1,
    operation: 'connect',
    requestId,
    capability: requestCapability,
    issuedAtMs: 1_000,
    expiresAtMs: 10_000,
    recoveryExpiresAtMs: 10_000,
    expectedAddress: null,
    reviewAction: 'wallet_discovery',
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

async function signMessageRequest(): Promise<TrustedSignerRequest> {
  const messageBase64 = 'aGVsbG8=';
  return createTrustedSignerRequest({
    protocol: 'desk-trusted-wallet',
    version: 1,
    operation: 'signMessage',
    requestId: '22222222-2222-4222-8222-222222222222',
    capability: CAPABILITY,
    issuedAtMs: 1_000,
    expiresAtMs: 2_000,
    recoveryExpiresAtMs: 10_000,
    expectedAddress: ADDRESS,
    reviewAction: 'offer',
    messageBase64,
    payloadDigestHex: bytesToHex(await sha256(base64ToBytes(messageBase64))),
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

function launchSender(documentId = 'launch-document'): chrome.runtime.MessageSender {
  return {
    origin: SIGNER_ORIGIN,
    url: trustedSignerLaunchUrl({
      signerOrigin: SIGNER_ORIGIN,
      extensionId: EXTENSION_ID,
      capability: CAPABILITY,
    }),
    tab: { id: TAB_ID } as chrome.tabs.Tab,
    frameId: 0,
    documentLifecycle: 'active',
    documentId,
  };
}

async function resumeSender(documentId = 'signer-document'): Promise<chrome.runtime.MessageSender> {
  const resumeDigestHex = await trustedSignerResumeDigest(CAPABILITY);
  return {
    ...launchSender(documentId),
    url: trustedSignerResumeUrl({
      signerOrigin: SIGNER_ORIGIN,
      extensionId: EXTENSION_ID,
      resumeDigestHex,
    }),
  };
}

function secretHello(): TrustedSignerExternalMessage {
  return {
    protocol: 'desk-trusted-wallet',
    version: 1,
    type: 'TRUSTED_SIGNER_SECRET_HELLO',
    capability: CAPABILITY,
  };
}

async function resume(): Promise<TrustedSignerExternalMessage> {
  return {
    protocol: 'desk-trusted-wallet',
    version: 1,
    type: 'TRUSTED_SIGNER_RESUME',
    resumeDigestHex: await trustedSignerResumeDigest(CAPABILITY),
  };
}

async function dispatch(
  event: ExternalMessageEvent,
  message: unknown,
  messageSender?: chrome.runtime.MessageSender,
): Promise<TrustedSignerExternalResponse> {
  const listener = [...event.listeners][0];
  if (!listener) throw new Error('Trusted signer listener is not installed');
  const messageType =
    typeof message === 'object' && message !== null && 'type' in message ? message.type : undefined;
  const actualSender =
    messageSender ??
    (messageType === 'TRUSTED_SIGNER_SECRET_HELLO' ? launchSender() : await resumeSender());
  return new Promise((resolve) => {
    const keepChannelOpen = listener(message, actualSender, (rawResponse) => {
      resolve(TrustedSignerExternalResponseSchema.parse(rawResponse));
    });
    expect(keepChannelOpen).toBe(true);
  });
}

async function claim(event: ExternalMessageEvent): Promise<TrustedSignerExternalResponse> {
  const redeemed = await dispatch(event, secretHello(), launchSender());
  if (redeemed.type !== 'TRUSTED_SIGNER_FRAGMENT_REDEEMED') {
    throw new Error('Expected fragment redemption');
  }
  return dispatch(event, await resume(), await resumeSender());
}

async function installed(
  input: {
    storage?: MemorySessionStorage;
    event?: ExternalMessageEvent;
    now?: () => number;
    authorizePromptStarted?: TrustedSignerPromptStartedAuthorizer;
  } = {},
): Promise<{
  runtime: TrustedSignerRuntime;
  storage: MemorySessionStorage;
  event: ExternalMessageEvent;
}> {
  const storage = input.storage ?? new MemorySessionStorage();
  const event = input.event ?? new ExternalMessageEvent();
  const runtime = await installTrustedSignerRuntime({
    configuredSignerOrigin: SIGNER_ORIGIN,
    extensionId: EXTENSION_ID,
    storageSession: storage,
    onMessageExternal: event,
    authorizePromptStarted:
      input.authorizePromptStarted ??
      (async (authorizationInput) => {
        const providerExpiresAtMs = authorizationInput.request.body.expiresAtMs;
        const committed = await authorizationInput.commitPromptStarted({
          notBeforeMs: authorizationInput.nowMs,
          expiresAtMs: providerExpiresAtMs,
        });
        return {
          promptStartedAtMs: committed.promptStartedAtMs,
          authorizedAtMs: authorizationInput.nowMs,
          providerExpiresAtMs,
        };
      }),
    now: input.now ?? (() => 1_000),
    createClaimId: () => CLAIM_ID,
  });
  if (runtime === null) throw new Error('Expected configured runtime');
  await runtime.ready();
  return { runtime, storage, event };
}

async function issue(
  runtime: TrustedSignerRuntime,
  trustedRequest = request(),
): Promise<TrustedSignerRequest> {
  const resolved = await trustedRequest;
  await runtime.issue({ request: resolved, expectedSignerTabId: TAB_ID, nowMs: 1_000 });
  return resolved;
}

describe('trusted signer extension runtime', () => {
  it('registers nothing for blank default builds', async () => {
    for (const configuredSignerOrigin of [undefined, null, ''] as const) {
      const storage = new MemorySessionStorage();
      const event = new ExternalMessageEvent();
      expect(
        installTrustedSignerRuntime({
          ...(configuredSignerOrigin === undefined ? {} : { configuredSignerOrigin }),
          extensionId: EXTENSION_ID,
          storageSession: storage,
          onMessageExternal: event,
        }),
      ).toBeNull();
      expect(event.listeners.size).toBe(0);
      expect(storage.accessLevelCalls).toBe(0);
      expect(storage.getCalls).toBe(0);
    }
  });

  it('rejects invalid configuration synchronously and keeps readiness failure closed', async () => {
    for (const configuredSignerOrigin of [
      'http://signer.desk.example',
      `${SIGNER_ORIGIN}/path`,
      'https://collectorcrypt.com',
    ]) {
      const event = new ExternalMessageEvent();
      expect(() =>
        installTrustedSignerRuntime({
          configuredSignerOrigin,
          extensionId: EXTENSION_ID,
          storageSession: new MemorySessionStorage(),
          onMessageExternal: event,
        }),
      ).toThrow();
      expect(event.listeners.size).toBe(0);
    }

    const unsupportedStorage: TrustedSignerSessionStorageArea = {
      get: async () => ({}),
      set: async () => undefined,
      remove: async () => undefined,
    };
    const unsupportedEvent = new ExternalMessageEvent();
    expect(() =>
      installTrustedSignerRuntime({
        configuredSignerOrigin: SIGNER_ORIGIN,
        extensionId: EXTENSION_ID,
        storageSession: unsupportedStorage,
        onMessageExternal: unsupportedEvent,
      }),
    ).toThrow(/Chrome 106/u);
    expect(unsupportedEvent.listeners.size).toBe(0);

    const missingAuthorizerEvent = new ExternalMessageEvent();
    expect(() =>
      installTrustedSignerRuntime({
        configuredSignerOrigin: SIGNER_ORIGIN,
        extensionId: EXTENSION_ID,
        storageSession: new MemorySessionStorage(),
        onMessageExternal: missingAuthorizerEvent,
      }),
    ).toThrow(/provider-time authorization/u);
    expect(missingAuthorizerEvent.listeners.size).toBe(0);

    const storage = new MemorySessionStorage();
    const event = new ExternalMessageEvent();
    storage.failAccessLevel = true;
    const runtime = installTrustedSignerRuntime({
      configuredSignerOrigin: SIGNER_ORIGIN,
      extensionId: EXTENSION_ID,
      storageSession: storage,
      onMessageExternal: event,
      authorizePromptStarted: async (authorizationInput) => {
        const providerExpiresAtMs = authorizationInput.request.body.expiresAtMs;
        const committed = await authorizationInput.commitPromptStarted({
          notBeforeMs: authorizationInput.nowMs,
          expiresAtMs: providerExpiresAtMs,
        });
        return {
          promptStartedAtMs: committed.promptStartedAtMs,
          authorizedAtMs: authorizationInput.nowMs,
          providerExpiresAtMs,
        };
      },
    });
    expect(runtime).not.toBeNull();
    // Listener registration is synchronous even though readiness later fails.
    expect(event.listeners.size).toBe(1);
    await expect(runtime?.ready()).rejects.toThrow(/restrict storage/u);
    await expect(dispatch(event, secretHello())).resolves.toMatchObject({
      type: 'TRUSTED_SIGNER_ERROR',
      ok: false,
      code: 'PERSISTENCE_FAILED',
    });
  });

  it('purges malformed and inclusively expired session records before listening', async () => {
    const storage = new MemorySessionStorage();
    const event = new ExternalMessageEvent();
    const expiredRequest = await request();
    const expired = TrustedSignerCapabilityRecordSchema.parse({
      version: 1,
      revision: 0,
      phase: 'pending',
      expectedSignerTabId: TAB_ID,
      request: expiredRequest,
    });
    storage.values[`${TRUSTED_SIGNER_SESSION_STORAGE_PREFIX}${CAPABILITY}`] = expired;
    storage.values[`${TRUSTED_SIGNER_SESSION_STORAGE_PREFIX}bad-key`] = { phase: 'hostile' };
    storage.values.unrelated = { retained: true };

    await installed({ storage, event, now: () => expiredRequest.body.expiresAtMs });

    expect(storage.values).toEqual({ unrelated: { retained: true } });
    expect(event.listeners.size).toBe(1);
  });

  it('strictly parses an external message before touching capability storage', async () => {
    const { storage, event } = await installed();
    const readsAfterStartup = storage.getCalls;
    const response = await dispatch(event, { ...secretHello(), extra: 'rejected' });

    expect(response).toEqual({
      protocol: 'desk-trusted-wallet',
      version: 1,
      type: 'TRUSTED_SIGNER_ERROR',
      ok: false,
      code: 'INVALID_MESSAGE',
    });
    expect(storage.getCalls).toBe(readsAfterStartup);
  });

  it('opportunistically purges malformed and inclusively expired records while alive', async () => {
    let now = 1_000;
    const { storage, event } = await installed({ now: () => now });
    const expiredRequest = await request();
    storage.values[`${TRUSTED_SIGNER_SESSION_STORAGE_PREFIX}${CAPABILITY}`] =
      TrustedSignerCapabilityRecordSchema.parse({
        version: 1,
        revision: 0,
        phase: 'pending',
        expectedSignerTabId: TAB_ID,
        request: expiredRequest,
      });
    storage.values[`${TRUSTED_SIGNER_SESSION_STORAGE_PREFIX}malformed-capability`] = {
      phase: 'hostile',
    };
    now = expiredRequest.body.expiresAtMs;

    await expect(dispatch(event, secretHello())).resolves.toMatchObject({
      type: 'TRUSTED_SIGNER_ERROR',
      ok: false,
      code: 'CAPABILITY_UNAVAILABLE',
    });
    expect(storage.values).toEqual({});
  });

  it('persists the one-shot claim before releasing the exact request', async () => {
    const { runtime, storage, event } = await installed();
    const trustedRequest = await issue(runtime);

    const response = await claim(event);

    expect(response).toMatchObject({
      type: 'TRUSTED_SIGNER_CLAIMED',
      ok: true,
      capability: CAPABILITY,
      claimId: CLAIM_ID,
      revision: 2,
      request: trustedRequest,
    });
    expect(
      TrustedSignerCapabilityRecordSchema.parse(
        storage.values[`${TRUSTED_SIGNER_SESSION_STORAGE_PREFIX}${CAPABILITY}`],
      ).phase,
    ).toBe('claimed');
    expect(launchSender().url).not.toContain(JSON.stringify(trustedRequest));
  });

  it('does not mistake an existing non-completed exact record for an ACKed absence', async () => {
    const { runtime } = await installed();
    const trustedRequest = await issue(runtime);

    await expect(
      runtime.lookupCompletedForRequest({
        requestId: trustedRequest.body.requestId,
        requestDigestHex: trustedRequest.requestDigestHex,
        nowMs: 1_000,
      }),
    ).rejects.toThrow(/not terminal/u);
  });

  it('reserves one live session per signer tab and inclusively purges it before reuse', async () => {
    let now = 1_000;
    const { runtime, storage } = await installed({ now: () => now });
    await issue(runtime);
    const replacementCapability = 'D'.repeat(43);
    const replacementRequest = await request(
      replacementCapability,
      '33333333-3333-4333-8333-333333333333',
    );
    await expect(
      runtime.issue({
        request: replacementRequest,
        expectedSignerTabId: TAB_ID,
        nowMs: now,
      }),
    ).rejects.toThrow(/reservation/u);

    now = 10_000;
    const freshReplacementRequest = await createTrustedSignerRequest({
      ...replacementRequest.body,
      issuedAtMs: now,
      expiresAtMs: 20_000,
      recoveryExpiresAtMs: 20_000,
    });
    await expect(
      runtime.issue({
        request: freshReplacementRequest,
        expectedSignerTabId: TAB_ID,
        nowMs: now,
      }),
    ).resolves.toMatchObject({
      record: { phase: 'pending', expectedSignerTabId: TAB_ID },
      persistedAtMs: now,
    });
    expect(storage.values[`${TRUSTED_SIGNER_SESSION_STORAGE_PREFIX}${CAPABILITY}`]).toBeUndefined();
  });

  it.each([
    ['clock rollback', 999],
    ['inclusive expiry', 10_000],
  ] as const)('fails closed after capability persistence on %s', async (_label, afterWriteMs) => {
    let nowMs = 1_000;
    const storage = new MemorySessionStorage();
    storage.afterSet = () => {
      nowMs = afterWriteMs;
    };
    const { runtime } = await installed({ storage, now: () => nowMs });
    const trustedRequest = await request();

    await expect(
      runtime.issue({ request: trustedRequest, expectedSignerTabId: TAB_ID, nowMs: 1_000 }),
    ).rejects.toThrow(/persistence|expired/u);
    expect(
      TrustedSignerCapabilityRecordSchema.parse(
        storage.values[`${TRUSTED_SIGNER_SESSION_STORAGE_PREFIX}${CAPABILITY}`],
      ),
    ).toMatchObject({ phase: 'pending', request: trustedRequest });
  });

  it('returns the exact post-write persistence receipt from inside the signer-tab lock', async () => {
    let nowMs = 1_001;
    const storage = new MemorySessionStorage();
    storage.afterSet = () => {
      nowMs = 1_002;
    };
    const { runtime } = await installed({ storage, now: () => nowMs });
    const trustedRequest = await request();

    await expect(
      runtime.issue({ request: trustedRequest, expectedSignerTabId: TAB_ID, nowMs: 1_000 }),
    ).resolves.toMatchObject({
      record: { phase: 'pending', request: trustedRequest },
      persistedAtMs: 1_002,
    });
  });

  it('rejects a persisted resume digest or phase history that is not derived exactly', async () => {
    const { runtime, storage, event } = await installed();
    await issue(runtime);
    const redeemed = await dispatch(event, secretHello(), launchSender());
    expect(redeemed.type).toBe('TRUSTED_SIGNER_FRAGMENT_REDEEMED');
    const key = `${TRUSTED_SIGNER_SESSION_STORAGE_PREFIX}${CAPABILITY}`;
    const stored = TrustedSignerCapabilityRecordSchema.parse(storage.values[key]);
    if (stored.phase !== 'fragment_redeemed') throw new Error('Expected redeemed record');
    storage.values[key] = { ...stored, resumeDigestHex: '0'.repeat(64) };

    await expect(dispatch(event, await resume(), await resumeSender())).resolves.toMatchObject({
      type: 'TRUSTED_SIGNER_ERROR',
      ok: false,
      code: 'CAPABILITY_UNAVAILABLE',
    });
    expect(storage.values[key]).toBeUndefined();
  });

  it('fails closed without releasing a request when claim persistence fails', async () => {
    const { runtime, storage, event } = await installed();
    await issue(runtime);
    storage.failNextSet = true;

    const response = await dispatch(event, secretHello());

    expect(response).toMatchObject({
      type: 'TRUSTED_SIGNER_ERROR',
      ok: false,
      code: 'PERSISTENCE_FAILED',
    });
    expect(
      TrustedSignerCapabilityRecordSchema.parse(
        storage.values[`${TRUSTED_SIGNER_SESSION_STORAGE_PREFIX}${CAPABILITY}`],
      ).phase,
    ).toBe('pending');
  });

  it('rechecks inclusive expiry before either concurrent HELLO can release request bytes', async () => {
    let now = 1_000;
    const storage = new MemorySessionStorage();
    const { runtime, event } = await installed({ storage, now: () => now });
    const trustedRequest = await issue(runtime);
    storage.afterSet = (items) => {
      const raw = items[`${TRUSTED_SIGNER_SESSION_STORAGE_PREFIX}${CAPABILITY}`];
      const parsed = TrustedSignerCapabilityRecordSchema.safeParse(raw);
      if (parsed.success && parsed.data.phase === 'claimed') {
        now = trustedRequest.body.expiresAtMs;
      }
    };

    const redeemed = await dispatch(event, secretHello(), launchSender());
    expect(redeemed.type).toBe('TRUSTED_SIGNER_FRAGMENT_REDEEMED');
    const resumeMessage = await resume();
    const cleanSender = await resumeSender();
    const responses = await Promise.all([
      dispatch(event, resumeMessage, cleanSender),
      dispatch(event, resumeMessage, cleanSender),
    ]);

    expect(responses).toEqual([
      expect.objectContaining({
        type: 'TRUSTED_SIGNER_ERROR',
        ok: false,
        code: 'TRANSITION_REJECTED',
      }),
      expect.objectContaining({
        type: 'TRUSTED_SIGNER_ERROR',
        ok: false,
        code: 'CAPABILITY_UNAVAILABLE',
      }),
    ]);
  });

  it('binds secret redemption, clean resume, and later transitions to their exact documents', async () => {
    const { runtime, event } = await installed();
    const trustedRequest = await issue(runtime);
    const valid = await resumeSender();
    await expect(dispatch(event, secretHello(), valid)).resolves.toMatchObject({
      type: 'TRUSTED_SIGNER_ERROR',
      ok: false,
      code: 'UNTRUSTED_SENDER',
    });
    await expect(
      dispatch(event, { ...secretHello(), capability: 'B'.repeat(43) }, launchSender()),
    ).resolves.toMatchObject({
      type: 'TRUSTED_SIGNER_ERROR',
      ok: false,
      code: 'CAPABILITY_UNAVAILABLE',
    });
    const redeemed = await dispatch(event, secretHello(), launchSender());
    expect(redeemed.type).toBe('TRUSTED_SIGNER_FRAGMENT_REDEEMED');
    const claimed = await dispatch(event, await resume(), valid);
    if (claimed.type !== 'TRUSTED_SIGNER_CLAIMED') throw new Error('Expected claim');
    await expect(dispatch(event, await resume(), valid)).resolves.toMatchObject({
      type: 'TRUSTED_SIGNER_ERROR',
      ok: false,
      code: 'CAPABILITY_UNAVAILABLE',
    });
    const prompt: TrustedSignerExternalMessage = {
      protocol: 'desk-trusted-wallet',
      version: 1,
      type: 'TRUSTED_SIGNER_PROMPT_STARTED',
      expectedRevision: 2,
      capability: CAPABILITY,
      requestId: trustedRequest.body.requestId,
      requestDigestHex: trustedRequest.requestDigestHex,
      claimId: claimed.claimId,
    };
    const withoutDocument = { ...valid };
    delete withoutDocument.documentId;
    const hostileSenders: chrome.runtime.MessageSender[] = [
      { ...valid, origin: 'https://attacker.example' },
      { ...valid, url: `https://attacker.example${TRUSTED_SIGNER_RESUME_PATH}` },
      { ...valid, url: `${SIGNER_ORIGIN}/wrong` },
      { ...valid, url: `${SIGNER_ORIGIN}/extension-wallet/v1/%72esume/` },
      { ...valid, url: `${SIGNER_ORIGIN}${TRUSTED_SIGNER_RESUME_PATH}?request=leak` },
      { ...valid, url: `${SIGNER_ORIGIN}${TRUSTED_SIGNER_RESUME_PATH}?` },
      {
        ...valid,
        url: trustedSignerLaunchUrl({
          signerOrigin: SIGNER_ORIGIN,
          extensionId: EXTENSION_ID,
          capability: CAPABILITY,
        }),
      },
      { ...valid, url: `${SIGNER_ORIGIN}${TRUSTED_SIGNER_RESUME_PATH}#capability=${CAPABILITY}` },
      { ...valid, url: `${SIGNER_ORIGIN}${TRUSTED_SIGNER_RESUME_PATH}#` },
      { ...valid, tab: { id: TAB_ID + 1 } as chrome.tabs.Tab },
      await resumeSender('replacement-document'),
      { ...valid, frameId: 1 },
      { ...valid, documentLifecycle: 'prerender' },
      withoutDocument,
    ];

    for (const hostileSender of hostileSenders) {
      await expect(dispatch(event, prompt, hostileSender)).resolves.toMatchObject({
        type: 'TRUSTED_SIGNER_ERROR',
        ok: false,
        code: 'UNTRUSTED_SENDER',
      });
    }

    await expect(dispatch(event, prompt, valid)).resolves.toMatchObject({
      type: 'TRUSTED_SIGNER_PROMPT_STARTED_ACK',
      ok: true,
      revision: 3,
      receipt: {
        promptStartedAtMs: 1_000,
        authorizedAtMs: 1_000,
        providerExpiresAtMs: 10_000,
      },
    });
  });

  it('ACKs prompt start only after persistence and rejects every duplicate prompt request', async () => {
    const { runtime, storage, event } = await installed();
    const trustedRequest = await issue(runtime);
    const claimed = await claim(event);
    if (claimed.type !== 'TRUSTED_SIGNER_CLAIMED') throw new Error('Expected claim');
    const prompt: TrustedSignerExternalMessage = {
      protocol: 'desk-trusted-wallet',
      version: 1,
      type: 'TRUSTED_SIGNER_PROMPT_STARTED',
      expectedRevision: 2,
      capability: CAPABILITY,
      requestId: trustedRequest.body.requestId,
      requestDigestHex: trustedRequest.requestDigestHex,
      claimId: claimed.claimId,
    };

    await expect(dispatch(event, prompt)).resolves.toMatchObject({
      type: 'TRUSTED_SIGNER_PROMPT_STARTED_ACK',
      ok: true,
      revision: 3,
      receipt: {
        promptStartedAtMs: 1_000,
        authorizedAtMs: 1_000,
        providerExpiresAtMs: 10_000,
      },
    });
    expect(
      TrustedSignerCapabilityRecordSchema.parse(
        storage.values[`${TRUSTED_SIGNER_SESSION_STORAGE_PREFIX}${CAPABILITY}`],
      ).phase,
    ).toBe('prompt_started');
    await expect(dispatch(event, prompt)).resolves.toMatchObject({
      type: 'TRUSTED_SIGNER_ERROR',
      ok: false,
      code: 'TRANSITION_REJECTED',
    });
  });

  it('passes the exact claimed request and signer document to provider-time authorization', async () => {
    let allow = false;
    const authorizations: Omit<
      Parameters<TrustedSignerPromptStartedAuthorizer>[0],
      'commitPromptStarted'
    >[] = [];
    const { runtime, storage, event } = await installed({
      authorizePromptStarted: async (input) => {
        const { commitPromptStarted, ...authorization } = input;
        authorizations.push(authorization);
        if (!allow) throw new Error('outer workflow changed');
        const providerExpiresAtMs = input.request.body.expiresAtMs;
        const committed = await commitPromptStarted({
          notBeforeMs: input.nowMs,
          expiresAtMs: providerExpiresAtMs,
        });
        return {
          promptStartedAtMs: committed.promptStartedAtMs,
          authorizedAtMs: input.nowMs,
          providerExpiresAtMs,
        };
      },
    });
    const trustedRequest = await issue(runtime, signMessageRequest());
    const claimed = await claim(event);
    if (claimed.type !== 'TRUSTED_SIGNER_CLAIMED') throw new Error('Expected claim');
    const prompt: TrustedSignerExternalMessage = {
      protocol: 'desk-trusted-wallet',
      version: 1,
      type: 'TRUSTED_SIGNER_PROMPT_STARTED',
      expectedRevision: 2,
      capability: CAPABILITY,
      requestId: trustedRequest.body.requestId,
      requestDigestHex: trustedRequest.requestDigestHex,
      claimId: claimed.claimId,
    };

    const missingRevision: Partial<typeof prompt> = { ...prompt };
    delete missingRevision.expectedRevision;
    for (const invalidPrompt of [{ ...prompt, expectedRevision: 1 }, missingRevision]) {
      await expect(dispatch(event, invalidPrompt)).resolves.toMatchObject({
        type: 'TRUSTED_SIGNER_ERROR',
        ok: false,
        code: 'INVALID_MESSAGE',
      });
    }
    expect(authorizations).toHaveLength(0);

    for (const [hostilePrompt, code] of [
      [{ ...prompt, claimId: 'D'.repeat(43) }, 'TRANSITION_REJECTED'],
      [{ ...prompt, requestId: '33333333-3333-4333-8333-333333333333' }, 'TRANSITION_REJECTED'],
      [{ ...prompt, requestDigestHex: '0'.repeat(64) }, 'TRANSITION_REJECTED'],
      [{ ...prompt, capability: 'B'.repeat(43) }, 'CAPABILITY_UNAVAILABLE'],
    ] as const) {
      await expect(dispatch(event, hostilePrompt)).resolves.toMatchObject({
        type: 'TRUSTED_SIGNER_ERROR',
        ok: false,
        code,
      });
    }
    expect(authorizations).toHaveLength(0);

    await expect(dispatch(event, prompt)).resolves.toMatchObject({
      type: 'TRUSTED_SIGNER_ERROR',
      ok: false,
      code: 'TRANSITION_REJECTED',
    });
    expect(
      TrustedSignerCapabilityRecordSchema.parse(
        storage.values[`${TRUSTED_SIGNER_SESSION_STORAGE_PREFIX}${CAPABILITY}`],
      ).phase,
    ).toBe('claimed');
    expect(authorizations).toHaveLength(1);
    expect(authorizations[0]).toEqual({
      request: trustedRequest,
      claimId: CLAIM_ID,
      signerDocument: {
        origin: SIGNER_ORIGIN,
        pathname: '/extension-wallet/v1/resume/',
        tabId: TAB_ID,
        documentId: 'signer-document',
        frameId: 0,
        documentLifecycle: 'active',
      },
      expectedSignerTabId: TAB_ID,
      nowMs: 1_000,
    });

    allow = true;
    await expect(dispatch(event, prompt)).resolves.toMatchObject({
      type: 'TRUSTED_SIGNER_PROMPT_STARTED_ACK',
      ok: true,
    });
    expect(authorizations).toHaveLength(2);
  });

  it('carries the completed authorizer clock floor into the final capability CAS', async () => {
    let nowMs = 1_000;
    const { runtime, storage, event } = await installed({
      now: () => nowMs,
      authorizePromptStarted: async (input) => {
        // Model a successful irreversible claim/final browser check at 1_010,
        // followed by a wall-clock rollback that remains above input.nowMs.
        nowMs = 1_005;
        const providerExpiresAtMs = input.request.body.expiresAtMs;
        const committed = await input.commitPromptStarted({
          notBeforeMs: 1_010,
          expiresAtMs: providerExpiresAtMs,
        });
        return {
          promptStartedAtMs: committed.promptStartedAtMs,
          authorizedAtMs: 1_010,
          providerExpiresAtMs,
        };
      },
    });
    const trustedRequest = await issue(runtime, signMessageRequest());
    const claimed = await claim(event);
    if (claimed.type !== 'TRUSTED_SIGNER_CLAIMED') throw new Error('Expected claim');

    await expect(
      dispatch(event, {
        protocol: 'desk-trusted-wallet',
        version: 1,
        type: 'TRUSTED_SIGNER_PROMPT_STARTED',
        expectedRevision: 2,
        capability: CAPABILITY,
        requestId: trustedRequest.body.requestId,
        requestDigestHex: trustedRequest.requestDigestHex,
        claimId: claimed.claimId,
      }),
    ).resolves.toMatchObject({
      type: 'TRUSTED_SIGNER_ERROR',
      ok: false,
      code: 'TRANSITION_REJECTED',
    });
    expect(
      TrustedSignerCapabilityRecordSchema.parse(
        storage.values[`${TRUSTED_SIGNER_SESSION_STORAGE_PREFIX}${CAPABILITY}`],
      ),
    ).toMatchObject({ phase: 'claimed', revision: 2 });
  });

  it('purges an inclusively expired claimed request before reporting nonterminal state', async () => {
    let now = 1_000;
    const { runtime, storage, event } = await installed({ now: () => now });
    const trustedRequest = await issue(runtime);
    const claimed = await claim(event);
    if (claimed.type !== 'TRUSTED_SIGNER_CLAIMED') throw new Error('Expected claim');

    await expect(
      runtime.lookupTerminalForRequest({
        requestId: trustedRequest.body.requestId,
        requestDigestHex: trustedRequest.requestDigestHex,
        nowMs: 9_999,
      }),
    ).rejects.toThrow(/not terminal/u);
    now = 10_000;
    await expect(
      runtime.lookupTerminalForRequest({
        requestId: trustedRequest.body.requestId,
        requestDigestHex: trustedRequest.requestDigestHex,
        nowMs: now,
      }),
    ).resolves.toBeNull();
    expect(storage.values[`${TRUSTED_SIGNER_SESSION_STORAGE_PREFIX}${CAPABILITY}`]).toBeUndefined();
  });

  it('retains prompt-started state through request expiry, then purges at recovery expiry', async () => {
    let now = 1_000;
    const { runtime, storage, event } = await installed({ now: () => now });
    const trustedRequest = await issue(runtime, signMessageRequest());
    const claimed = await claim(event);
    if (claimed.type !== 'TRUSTED_SIGNER_CLAIMED') throw new Error('Expected claim');
    await dispatch(event, {
      protocol: 'desk-trusted-wallet',
      version: 1,
      type: 'TRUSTED_SIGNER_PROMPT_STARTED',
      expectedRevision: 2,
      capability: CAPABILITY,
      requestId: trustedRequest.body.requestId,
      requestDigestHex: trustedRequest.requestDigestHex,
      claimId: claimed.claimId,
    });

    now = 2_000;
    await expect(
      runtime.lookupTerminalForRequest({
        requestId: trustedRequest.body.requestId,
        requestDigestHex: trustedRequest.requestDigestHex,
        nowMs: now,
      }),
    ).rejects.toThrow(/not terminal/u);
    now = 10_000;
    await expect(
      runtime.lookupTerminalForRequest({
        requestId: trustedRequest.body.requestId,
        requestDigestHex: trustedRequest.requestDigestHex,
        nowMs: now,
      }),
    ).resolves.toBeNull();
    expect(storage.values[`${TRUSTED_SIGNER_SESSION_STORAGE_PREFIX}${CAPABILITY}`]).toBeUndefined();
  });

  it('recovers after a worker restart and persists completion before ACK', async () => {
    let now = 1_000;
    const first = await installed({ now: () => now });
    const trustedRequest = await issue(first.runtime);
    const claimed = await claim(first.event);
    if (claimed.type !== 'TRUSTED_SIGNER_CLAIMED') throw new Error('Expected claim');
    const common = {
      protocol: 'desk-trusted-wallet' as const,
      version: 1 as const,
      capability: CAPABILITY,
      requestId: trustedRequest.body.requestId,
      requestDigestHex: trustedRequest.requestDigestHex,
      claimId: claimed.claimId,
    };
    await dispatch(first.event, {
      ...common,
      type: 'TRUSTED_SIGNER_PROMPT_STARTED',
      expectedRevision: 2,
    });
    uninstallTrustedSignerRuntime(first.runtime, first.event);

    now = 2_000;
    const restarted = await installed({
      storage: first.storage,
      event: first.event,
      now: () => now,
    });
    const result = { operation: 'connect' as const, address: ADDRESS };
    await expect(
      dispatch(restarted.event, { ...common, type: 'TRUSTED_SIGNER_COMPLETE', result }),
    ).resolves.toMatchObject({
      type: 'TRUSTED_SIGNER_COMPLETE_ACK',
      ok: true,
      revision: 4,
    });
    const stored = TrustedSignerCapabilityRecordSchema.parse(
      first.storage.values[`${TRUSTED_SIGNER_SESSION_STORAGE_PREFIX}${CAPABILITY}`],
    );
    expect(stored).toMatchObject({ phase: 'completed', result });
    await expect(
      restarted.runtime.recoverCompleted({
        capability: CAPABILITY,
        claimId: CLAIM_ID,
        requestId: trustedRequest.body.requestId,
        requestDigestHex: trustedRequest.requestDigestHex,
        nowMs: now,
      }),
    ).resolves.toEqual(result);
    const recoveredWithoutPersistedSecrets = await restarted.runtime.recoverCompletedForRequest({
      requestId: trustedRequest.body.requestId,
      requestDigestHex: trustedRequest.requestDigestHex,
      nowMs: now,
    });
    expect(recoveredWithoutPersistedSecrets).toEqual({
      capability: CAPABILITY,
      claimId: CLAIM_ID,
      requestId: trustedRequest.body.requestId,
      requestDigestHex: trustedRequest.requestDigestHex,
      expectedSignerTabId: TAB_ID,
      request: trustedRequest,
      phase: 'completed',
      result,
    });
    await expect(
      restarted.runtime.recoverCompletedForRequest({
        requestId: '22222222-2222-4222-8222-222222222222',
        requestDigestHex: trustedRequest.requestDigestHex,
        nowMs: now,
      }),
    ).rejects.toThrow(/partial correlation collision/u);
    await expect(
      restarted.runtime.lookupCompletedForRequest({
        requestId: trustedRequest.body.requestId,
        requestDigestHex: '0'.repeat(64),
        nowMs: now,
      }),
    ).rejects.toThrow(/partial correlation collision/u);

    await expect(
      restarted.runtime.acknowledgeCompletedHandoff({
        capability: recoveredWithoutPersistedSecrets.capability,
        claimId: recoveredWithoutPersistedSecrets.claimId,
        requestId: recoveredWithoutPersistedSecrets.requestId,
        requestDigestHex: recoveredWithoutPersistedSecrets.requestDigestHex,
        result: recoveredWithoutPersistedSecrets.result,
        nowMs: now,
      }),
    ).resolves.toEqual(result);
    expect(
      first.storage.values[`${TRUSTED_SIGNER_SESSION_STORAGE_PREFIX}${CAPABILITY}`],
    ).toBeUndefined();
    await expect(
      restarted.runtime.recoverCompletedForRequest({
        requestId: trustedRequest.body.requestId,
        requestDigestHex: trustedRequest.requestDigestHex,
        nowMs: now,
      }),
    ).rejects.toThrow(/No exact completed/u);
    await expect(
      restarted.runtime.lookupCompletedForRequest({
        requestId: trustedRequest.body.requestId,
        requestDigestHex: trustedRequest.requestDigestHex,
        nowMs: now,
      }),
    ).resolves.toBeNull();

    uninstallTrustedSignerRuntime(restarted.runtime, restarted.event);
    const afterBrowserRestart = await installed({ now: () => now });
    await expect(
      afterBrowserRestart.runtime.lookupCompletedForRequest({
        requestId: trustedRequest.body.requestId,
        requestDigestHex: trustedRequest.requestDigestHex,
        nowMs: now,
      }),
    ).resolves.toBeNull();
  });

  it('fails closed instead of treating malformed session storage as an ACKed absence', async () => {
    const value = await installed();
    value.storage.values[`${TRUSTED_SIGNER_SESSION_STORAGE_PREFIX}malformed-after-ready`] = {
      phase: 'hostile',
    };

    await expect(
      value.runtime.lookupCompletedForRequest({
        requestId: '11111111-1111-4111-8111-111111111111',
        requestDigestHex: '0'.repeat(64),
        nowMs: 1_000,
      }),
    ).rejects.toThrow(/malformed/u);
  });

  it('returns no completion ACK when durable persistence fails', async () => {
    const { runtime, storage, event } = await installed();
    const trustedRequest = await issue(runtime);
    const claimed = await claim(event);
    if (claimed.type !== 'TRUSTED_SIGNER_CLAIMED') throw new Error('Expected claim');
    const common = {
      protocol: 'desk-trusted-wallet' as const,
      version: 1 as const,
      capability: CAPABILITY,
      requestId: trustedRequest.body.requestId,
      requestDigestHex: trustedRequest.requestDigestHex,
      claimId: claimed.claimId,
    };
    await dispatch(event, {
      ...common,
      type: 'TRUSTED_SIGNER_PROMPT_STARTED',
      expectedRevision: 2,
    });
    storage.failNextSet = true;

    await expect(
      dispatch(event, {
        ...common,
        type: 'TRUSTED_SIGNER_COMPLETE',
        result: { operation: 'connect', address: ADDRESS },
      }),
    ).resolves.toMatchObject({
      type: 'TRUSTED_SIGNER_ERROR',
      ok: false,
      code: 'PERSISTENCE_FAILED',
    });
    expect(
      TrustedSignerCapabilityRecordSchema.parse(
        storage.values[`${TRUSTED_SIGNER_SESSION_STORAGE_PREFIX}${CAPABILITY}`],
      ).phase,
    ).toBe('prompt_started');
  });

  it('persists cancellation, idempotently ACKs the same cancellation, and rejects a reload', async () => {
    const { runtime, storage, event } = await installed();
    const trustedRequest = await issue(runtime);
    const claimed = await claim(event);
    if (claimed.type !== 'TRUSTED_SIGNER_CLAIMED') throw new Error('Expected claim');
    const cancel: TrustedSignerExternalMessage = {
      protocol: 'desk-trusted-wallet',
      version: 1,
      type: 'TRUSTED_SIGNER_CANCEL',
      capability: CAPABILITY,
      requestId: trustedRequest.body.requestId,
      requestDigestHex: trustedRequest.requestDigestHex,
      claimId: claimed.claimId,
      reason: 'USER_REJECTED',
    };

    await expect(dispatch(event, cancel)).resolves.toMatchObject({
      type: 'TRUSTED_SIGNER_CANCEL_ACK',
      ok: true,
      revision: 3,
    });
    expect(
      TrustedSignerCapabilityRecordSchema.parse(
        storage.values[`${TRUSTED_SIGNER_SESSION_STORAGE_PREFIX}${CAPABILITY}`],
      ).phase,
    ).toBe('cancelled');
    await expect(dispatch(event, cancel)).resolves.toMatchObject({
      type: 'TRUSTED_SIGNER_CANCEL_ACK',
      ok: true,
      revision: 3,
    });
    await expect(
      dispatch(event, cancel, await resumeSender('reloaded-document')),
    ).resolves.toMatchObject({
      type: 'TRUSTED_SIGNER_ERROR',
      ok: false,
      code: 'UNTRUSTED_SENDER',
    });
  });

  it('serializes COMPLETE against CANCEL and exposes one exact terminal outcome', async () => {
    let now = 1_000;
    const { runtime, storage, event } = await installed({ now: () => now });
    const trustedRequest = await issue(runtime);
    const claimed = await claim(event);
    if (claimed.type !== 'TRUSTED_SIGNER_CLAIMED') throw new Error('Expected claim');
    const common = {
      protocol: 'desk-trusted-wallet' as const,
      version: 1 as const,
      capability: CAPABILITY,
      requestId: trustedRequest.body.requestId,
      requestDigestHex: trustedRequest.requestDigestHex,
      claimId: claimed.claimId,
    };
    await dispatch(event, {
      ...common,
      type: 'TRUSTED_SIGNER_PROMPT_STARTED',
      expectedRevision: 2,
    });
    now = 2_000;
    const responses = await Promise.all([
      dispatch(event, {
        ...common,
        type: 'TRUSTED_SIGNER_CANCEL',
        reason: 'USER_REJECTED',
      }),
      dispatch(event, {
        ...common,
        type: 'TRUSTED_SIGNER_COMPLETE',
        result: { operation: 'connect', address: ADDRESS },
      }),
    ]);
    expect(responses.filter((response) => response.ok)).toHaveLength(1);
    expect(responses.filter((response) => !response.ok)).toHaveLength(1);

    const outcome = await runtime.recoverOutcomeForRequest({
      requestId: trustedRequest.body.requestId,
      requestDigestHex: trustedRequest.requestDigestHex,
      nowMs: now,
    });
    expect(outcome.phase).toBe('cancelled');
    if (outcome.phase !== 'cancelled') throw new Error('Expected cancellation to win');
    expect(outcome).toMatchObject({
      reason: 'USER_REJECTED',
      cancelledAtMs: now,
      promptStartedAtMs: 1_000,
    });
    await runtime.acknowledgeCancelledHandoff({
      capability: outcome.capability,
      claimId: outcome.claimId,
      requestId: outcome.requestId,
      requestDigestHex: outcome.requestDigestHex,
      reason: outcome.reason,
      cancelledAtMs: outcome.cancelledAtMs,
      promptStartedAtMs: outcome.promptStartedAtMs,
      nowMs: now,
    });
    expect(storage.values[`${TRUSTED_SIGNER_SESSION_STORAGE_PREFIX}${CAPABILITY}`]).toBeUndefined();
  });
});
