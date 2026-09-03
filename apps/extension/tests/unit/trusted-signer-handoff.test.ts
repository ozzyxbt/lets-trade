import { bytesToBase64 } from '@desk/domain';
import {
  TrustedSignerCapabilityRecordSchema,
  type TrustedSignerResult,
} from '@desk/wallet-transport';
import { describe, expect, it } from 'vitest';

import {
  markTrustedSignerCancelledPendingAck,
  markTrustedSignerConsumedPendingAck,
  TrustedSignerHandoffController,
  TrustedSignerOuterCorrelationSchema,
  type StartTrustedSignerHandoffInput,
  type TrustedSignerHandoffMarketplaceContext,
  type TrustedSignerHandoffOperation,
  type TrustedSignerHandoffRuntime,
  type TrustedSignerHandoffTabApi,
} from '../../src/bridge/trusted-signer-handoff';
import type {
  TrustedSignerRuntimeCompletedRequest,
  TrustedSignerRuntimeTerminalRequest,
} from '../../src/bridge/trusted-signer-runtime';

const SIGNER_ORIGIN = 'https://signer.desk.example';
const EXTENSION_ID = 'a'.repeat(32);
const CAPABILITY = 'A'.repeat(43);
const CLAIM_ID = 'C'.repeat(43);
const REQUEST_ID = '11111111-1111-4111-8111-111111111111';
const TAB_ID = 91;
const NOW_MS = 1_000;
const ADDRESS = '11111111111111111111111111111111';
const TRANSACTION_BASE64 = bytesToBase64(new Uint8Array([1, 2, 3, 4]));

const CONTEXT: TrustedSignerHandoffMarketplaceContext = {
  marketplaceOrigin: 'https://collectorcrypt.com',
  marketplaceRouteKey: 'https://collectorcrypt.com/assets/solana/example',
  marketplaceDocumentId: 'marketplace-document',
  targetMint: ADDRESS,
  chain: 'solana:localnet',
};

const OPERATION: TrustedSignerHandoffOperation = {
  operation: 'signTransaction',
  expectedAddress: ADDRESS,
  reviewAction: 'atomic_fill',
  transactionBase64: TRANSACTION_BASE64,
  transactionKind: 'versioned',
};

type IssueInput = Parameters<TrustedSignerHandoffRuntime['issue']>[0];
type AckInput = Parameters<TrustedSignerHandoffRuntime['acknowledgeCompletedHandoff']>[0];
type CancelAckInput = Parameters<TrustedSignerHandoffRuntime['acknowledgeCancelledHandoff']>[0];

class FakeRuntime implements TrustedSignerHandoffRuntime {
  readonly issueInputs: IssueInput[] = [];
  readonly recoverInputs: Parameters<
    TrustedSignerHandoffRuntime['recoverCompletedForRequest']
  >[0][] = [];
  readonly lookupInputs: Parameters<TrustedSignerHandoffRuntime['lookupCompletedForRequest']>[0][] =
    [];
  readonly ackInputs: AckInput[] = [];
  readonly cancelAckInputs: CancelAckInput[] = [];
  recovered: TrustedSignerRuntimeTerminalRequest | null = null;
  order?: string[];
  persistedAtMs: number | null = null;

  async issue(input: IssueInput): ReturnType<TrustedSignerHandoffRuntime['issue']> {
    this.order?.push('runtime.issue');
    this.issueInputs.push(input);
    return {
      record: TrustedSignerCapabilityRecordSchema.parse({
        version: 1,
        revision: 0,
        phase: 'pending',
        expectedSignerTabId: input.expectedSignerTabId,
        request: input.request,
      }),
      persistedAtMs: this.persistedAtMs ?? input.nowMs,
    };
  }

  async recoverCompletedForRequest(
    input: Parameters<TrustedSignerHandoffRuntime['recoverCompletedForRequest']>[0],
  ): Promise<TrustedSignerRuntimeCompletedRequest> {
    this.recoverInputs.push(input);
    if (this.recovered === null) throw new Error('No completed fake request');
    if (
      this.recovered.requestId !== input.requestId ||
      this.recovered.requestDigestHex !== input.requestDigestHex
    ) {
      throw new Error('No exact completed fake request');
    }
    if (this.recovered.phase !== 'completed') throw new Error('Fake request was cancelled');
    return this.recovered;
  }

  async lookupCompletedForRequest(
    input: Parameters<TrustedSignerHandoffRuntime['lookupCompletedForRequest']>[0],
  ): Promise<TrustedSignerRuntimeCompletedRequest | null> {
    this.lookupInputs.push(input);
    if (this.recovered === null) return null;
    if (
      this.recovered.requestId !== input.requestId ||
      this.recovered.requestDigestHex !== input.requestDigestHex
    ) {
      return null;
    }
    if (this.recovered.phase !== 'completed') throw new Error('Fake request was cancelled');
    return this.recovered;
  }

  async recoverOutcomeForRequest(
    input: Parameters<TrustedSignerHandoffRuntime['recoverOutcomeForRequest']>[0],
  ): Promise<TrustedSignerRuntimeTerminalRequest> {
    this.recoverInputs.push(input);
    const recovered = await this.lookupTerminalForRequest(input);
    if (recovered === null) throw new Error('No terminal fake request');
    return recovered;
  }

  async lookupTerminalForRequest(
    input: Parameters<TrustedSignerHandoffRuntime['lookupTerminalForRequest']>[0],
  ): Promise<TrustedSignerRuntimeTerminalRequest | null> {
    this.lookupInputs.push(input);
    if (this.recovered === null) return null;
    if (
      this.recovered.requestId !== input.requestId ||
      this.recovered.requestDigestHex !== input.requestDigestHex
    ) {
      return null;
    }
    return this.recovered;
  }

  async acknowledgeCompletedHandoff(input: AckInput): Promise<TrustedSignerResult> {
    this.ackInputs.push(input);
    return input.result;
  }

  async acknowledgeCancelledHandoff(input: CancelAckInput): Promise<void> {
    this.cancelAckInputs.push(input);
  }
}

class FakeTabs implements TrustedSignerHandoffTabApi {
  readonly creates: Array<Readonly<{ url: 'about:blank'; active: false }>> = [];
  readonly updates: Array<{
    tabId: number;
    properties: Readonly<{ url: string; active: true }>;
  }> = [];
  readonly removes: number[] = [];
  order?: string[];
  failUpdate = false;

  async create(
    properties: Readonly<{ url: 'about:blank'; active: false }>,
  ): Promise<{ id?: number }> {
    this.order?.push('tabs.create');
    this.creates.push(properties);
    return { id: TAB_ID };
  }

  async update(
    tabId: number,
    properties: Readonly<{ url: string; active: true }>,
  ): Promise<unknown> {
    this.order?.push('tabs.update');
    this.updates.push({ tabId, properties });
    if (this.failUpdate) throw new Error('ambiguous tab update failure');
    return { id: tabId };
  }

  async remove(tabId: number): Promise<void> {
    this.order?.push('tabs.remove');
    this.removes.push(tabId);
  }
}

function setup(input: { now?: () => number } = {}) {
  const runtime = new FakeRuntime();
  const tabs = new FakeTabs();
  const controller = new TrustedSignerHandoffController({
    runtime,
    tabs,
    signerOrigin: SIGNER_ORIGIN,
    extensionId: EXTENSION_ID,
    now: input.now ?? (() => NOW_MS),
    createCapability: () => CAPABILITY,
  });
  return { controller, runtime, tabs };
}

function startInput(
  overrides: Partial<{
    context: TrustedSignerHandoffMarketplaceContext;
    operation: TrustedSignerHandoffOperation;
    requestExpiresAtMs: number;
    resourceExpiresAtMs: number;
  }> = {},
): StartTrustedSignerHandoffInput {
  return {
    requestId: REQUEST_ID,
    context: overrides.context ?? CONTEXT,
    resourceExpiresAtMs: overrides.resourceExpiresAtMs ?? NOW_MS + 600_000,
    ...(overrides.requestExpiresAtMs === undefined
      ? {}
      : { requestExpiresAtMs: overrides.requestExpiresAtMs }),
    operation: overrides.operation ?? OPERATION,
    persistOuterCorrelation: async (_correlation, bounds) => ({
      persistedAtMs: bounds.notBeforeMs,
    }),
    assertBeforeLaunch: async (_correlation, _request, bounds) => ({
      authorizedAtMs: bounds.notBeforeMs,
    }),
    persistLaunchAttempted: async (_correlation, bounds) => ({
      persistedAtMs: bounds.notBeforeMs,
    }),
  };
}

function completedFromIssue(
  input: IssueInput,
  result: TrustedSignerResult,
): TrustedSignerRuntimeCompletedRequest {
  return {
    capability: input.request.body.capability,
    claimId: CLAIM_ID,
    requestId: input.request.body.requestId,
    requestDigestHex: input.request.requestDigestHex,
    expectedSignerTabId: input.expectedSignerTabId,
    request: input.request,
    phase: 'completed',
    result,
  };
}

function cancelledFromIssue(
  input: IssueInput,
  overrides: Partial<{
    reason: 'USER_REJECTED' | 'WALLET_UNAVAILABLE' | 'WALLET_ERROR';
    cancelledAtMs: number;
    promptStartedAtMs: number | null;
  }> = {},
): TrustedSignerRuntimeTerminalRequest {
  return {
    capability: input.request.body.capability,
    claimId: CLAIM_ID,
    requestId: input.request.body.requestId,
    requestDigestHex: input.request.requestDigestHex,
    expectedSignerTabId: input.expectedSignerTabId,
    request: input.request,
    phase: 'cancelled',
    reason: overrides.reason ?? 'USER_REJECTED',
    cancelledAtMs: overrides.cancelledAtMs ?? 2_000,
    promptStartedAtMs: overrides.promptStartedAtMs ?? 1_500,
  };
}

describe('trusted signer two-phase handoff controller', () => {
  it('preallocates inactive, persists both bindings, then performs the only navigation', async () => {
    const order: string[] = [];
    const { controller, runtime, tabs } = setup();
    runtime.order = order;
    tabs.order = order;
    const persisted: unknown[] = [];
    let transientAssertedRequest: IssueInput['request'] | null = null;

    const started = await controller.start({
      ...startInput(),
      persistOuterCorrelation: async (correlation, bounds) => {
        order.push('outer.issued');
        persisted.push(correlation);
        return { persistedAtMs: bounds.notBeforeMs };
      },
      assertBeforeLaunch: async (correlation, request, bounds) => {
        order.push('outer.assert');
        expect(correlation.phase).toBe('launch_attempted');
        transientAssertedRequest = request;
        return { authorizedAtMs: bounds.notBeforeMs };
      },
      persistLaunchAttempted: async (correlation, bounds) => {
        order.push('outer.launch_attempted');
        persisted.push(correlation);
        return { persistedAtMs: bounds.notBeforeMs };
      },
    });

    expect(order).toEqual([
      'tabs.create',
      'runtime.issue',
      'outer.issued',
      'outer.launch_attempted',
      'outer.assert',
      'tabs.update',
    ]);
    expect(tabs.creates).toEqual([{ url: 'about:blank', active: false }]);
    expect(tabs.updates).toHaveLength(1);
    expect(tabs.removes).toEqual([]);
    expect(started.correlation).toMatchObject({
      phase: 'launch_attempted',
      operation: 'signTransaction',
      expectedAddress: ADDRESS,
      expectedSignerTabId: TAB_ID,
      issuedAtMs: NOW_MS,
      expiresAtMs: NOW_MS + 120_000,
      recoveryExpiresAtMs: NOW_MS + 600_000,
    });

    const issuedRequest = runtime.issueInputs[0]?.request;
    expect(transientAssertedRequest).toBe(issuedRequest);
    expect(issuedRequest?.body).toMatchObject({
      operation: 'signTransaction',
      reviewAction: 'atomic_fill',
      transactionKind: 'versioned',
      transactionBase64: TRANSACTION_BASE64,
      context: {
        ...CONTEXT,
        extensionId: EXTENSION_ID,
        signerOrigin: SIGNER_ORIGIN,
        signerPath: '/extension-wallet/v1/',
      },
    });
    expect(started.correlation.requestDigestHex).toBe(issuedRequest?.requestDigestHex);
    expect(started.correlation.payloadDigestHex).toBe(
      issuedRequest?.body.operation === 'signTransaction'
        ? issuedRequest.body.payloadDigestHex
        : undefined,
    );

    const launchUrl = new URL(tabs.updates[0]?.properties.url ?? '');
    expect(launchUrl.origin).toBe(SIGNER_ORIGIN);
    expect(launchUrl.pathname).toBe('/extension-wallet/v1/');
    expect([...new URLSearchParams(launchUrl.hash.slice(1)).entries()]).toEqual([
      ['extension', EXTENSION_ID],
      ['capability', CAPABILITY],
    ]);
    expect(launchUrl.href).not.toContain(REQUEST_ID);
    expect(launchUrl.href).not.toContain(TRANSACTION_BASE64);

    for (const value of [started, ...persisted]) {
      const serialized = JSON.stringify(value);
      expect(serialized).not.toContain('capability');
      expect(serialized).not.toContain('claimId');
      expect(serialized).not.toContain(CAPABILITY);
      expect(serialized).not.toContain(CLAIM_ID);
    }
  });

  it('rejects malformed operation bindings before tab creation', async () => {
    const { controller, runtime, tabs } = setup();
    const malformedOperation = {
      ...OPERATION,
      expectedAddress: null,
    } as unknown as TrustedSignerHandoffOperation;

    await expect(controller.start(startInput({ operation: malformedOperation }))).rejects.toThrow();
    expect(tabs.creates).toEqual([]);
    expect(runtime.issueInputs).toEqual([]);

    const valid = (await controller.start(startInput())).correlation;
    for (const malformed of [
      { ...valid, expectedAddress: null },
      { ...valid, payloadDigestHex: null },
      { ...valid, expectedAddress: null, payloadDigestHex: null },
    ]) {
      expect(TrustedSignerOuterCorrelationSchema.safeParse(malformed).success).toBe(false);
    }
  });

  it('rechecks inclusive expiry before issue and immediately before navigation', async () => {
    const beforeIssueTimes = [NOW_MS, NOW_MS + 120_000];
    const beforeIssue = setup({ now: () => beforeIssueTimes.shift() ?? NOW_MS + 120_000 });
    await expect(beforeIssue.controller.start(startInput())).rejects.toThrow(/expired/u);
    expect(beforeIssue.runtime.issueInputs).toEqual([]);
    expect(beforeIssue.tabs.updates).toEqual([]);
    expect(beforeIssue.tabs.removes).toEqual([TAB_ID]);

    const rollbackBeforeMarkerTimes = [NOW_MS, NOW_MS + 2, NOW_MS + 1];
    const rollbackBeforeMarker = setup({
      now: () => rollbackBeforeMarkerTimes.shift() ?? NOW_MS + 1,
    });
    await expect(rollbackBeforeMarker.controller.start(startInput())).rejects.toThrow(
      /clock moved backwards/i,
    );
    expect(rollbackBeforeMarker.runtime.issueInputs).toHaveLength(1);
    expect(rollbackBeforeMarker.tabs.updates).toEqual([]);
    expect(rollbackBeforeMarker.tabs.removes).toEqual([TAB_ID]);

    const beforeNavigationTimes = [NOW_MS, NOW_MS, NOW_MS, NOW_MS + 120_000];
    const beforeNavigation = setup({
      now: () => beforeNavigationTimes.shift() ?? NOW_MS + 120_000,
    });
    await expect(beforeNavigation.controller.start(startInput())).rejects.toThrow(/expired/u);
    expect(beforeNavigation.runtime.issueInputs).toHaveLength(1);
    expect(beforeNavigation.tabs.updates).toEqual([]);
    expect(beforeNavigation.tabs.removes).toEqual([TAB_ID]);

    const rollbackTimes = [NOW_MS, NOW_MS, NOW_MS + 2, NOW_MS + 1];
    const rollbackBeforeNavigation = setup({
      now: () => rollbackTimes.shift() ?? NOW_MS + 1,
    });
    await expect(rollbackBeforeNavigation.controller.start(startInput())).rejects.toThrow(
      /expired/u,
    );
    expect(rollbackBeforeNavigation.runtime.issueInputs).toHaveLength(1);
    expect(rollbackBeforeNavigation.tabs.updates).toEqual([]);
    expect(rollbackBeforeNavigation.tabs.removes).toEqual([TAB_ID]);
  });

  it.each([
    ['runtime persistence', 'runtime', NOW_MS - 1],
    ['runtime persistence inclusive expiry', 'runtime', NOW_MS + 120_000],
    ['outer issuance persistence', 'outer', NOW_MS - 1],
    ['outer issuance persistence inclusive expiry', 'outer', NOW_MS + 120_000],
    ['launch marker persistence', 'marker', NOW_MS - 1],
    ['launch marker persistence inclusive expiry', 'marker', NOW_MS + 120_000],
    ['final authorization', 'authorization', NOW_MS - 1],
    ['final authorization inclusive expiry', 'authorization', NOW_MS + 120_000],
  ] as const)(
    'rejects a non-monotonic %s receipt before navigation',
    async (_label, stage, atMs) => {
      const value = setup();
      if (stage === 'runtime') value.runtime.persistedAtMs = atMs;
      const defaults = startInput();
      await expect(
        value.controller.start({
          ...defaults,
          persistOuterCorrelation:
            stage === 'outer'
              ? async () => ({ persistedAtMs: atMs })
              : defaults.persistOuterCorrelation,
          persistLaunchAttempted:
            stage === 'marker'
              ? async () => ({ persistedAtMs: atMs })
              : defaults.persistLaunchAttempted,
          assertBeforeLaunch:
            stage === 'authorization'
              ? async () => ({ authorizedAtMs: atMs })
              : defaults.assertBeforeLaunch,
        }),
      ).rejects.toThrow(/bounds|expired/u);
      expect(value.tabs.updates).toEqual([]);
      expect(value.tabs.removes).toEqual([TAB_ID]);
    },
  );

  it('carries each neighboring launch receipt into the next exact bounds', async () => {
    const times = [NOW_MS, NOW_MS + 4, NOW_MS + 6, NOW_MS + 8];
    const value = setup({ now: () => times.shift() ?? NOW_MS + 8 });
    value.runtime.persistedAtMs = NOW_MS + 5;
    const receivedBounds: unknown[] = [];

    await expect(
      value.controller.start({
        ...startInput(),
        persistOuterCorrelation: async (_correlation, bounds) => {
          receivedBounds.push(bounds);
          return { persistedAtMs: NOW_MS + 6 };
        },
        persistLaunchAttempted: async (_correlation, bounds) => {
          receivedBounds.push(bounds);
          return { persistedAtMs: NOW_MS + 7 };
        },
        assertBeforeLaunch: async (_correlation, _request, bounds) => {
          receivedBounds.push(bounds);
          return { authorizedAtMs: NOW_MS + 8 };
        },
      }),
    ).resolves.toMatchObject({ correlation: { launchAttemptedAtMs: NOW_MS + 6 } });
    expect(receivedBounds).toEqual([
      { notBeforeMs: NOW_MS + 5, expiresAtMs: NOW_MS + 120_000 },
      { notBeforeMs: NOW_MS + 6, expiresAtMs: NOW_MS + 120_000 },
      { notBeforeMs: NOW_MS + 7, expiresAtMs: NOW_MS + 120_000 },
    ]);
    expect(value.tabs.updates).toHaveLength(1);
  });

  it('bounds the live request separately without shortening recovery', async () => {
    const { controller, runtime } = setup();
    const requestExpiresAtMs = NOW_MS + 30_000;

    const started = await controller.start(startInput({ requestExpiresAtMs }));

    expect(runtime.issueInputs[0]?.request.body).toMatchObject({
      expiresAtMs: requestExpiresAtMs,
      recoveryExpiresAtMs: NOW_MS + 600_000,
    });
    expect(started.correlation).toMatchObject({
      expiresAtMs: requestExpiresAtMs,
      recoveryExpiresAtMs: NOW_MS + 600_000,
    });

    const expired = setup();
    await expect(
      expired.controller.start(startInput({ requestExpiresAtMs: NOW_MS })),
    ).rejects.toThrow(/expired/u);
    expect(expired.tabs.creates).toEqual([]);
    expect(expired.runtime.issueInputs).toEqual([]);
  });

  it('closes only a never-navigated tab and treats an update failure as ambiguous', async () => {
    const beforeNavigation = setup();
    await expect(
      beforeNavigation.controller.start({
        ...startInput(),
        assertBeforeLaunch: async () => {
          throw new Error('outer CAS failed');
        },
      }),
    ).rejects.toThrow(/CAS/u);
    expect(beforeNavigation.tabs.updates).toEqual([]);
    expect(beforeNavigation.tabs.removes).toEqual([TAB_ID]);

    const ambiguous = setup();
    ambiguous.tabs.failUpdate = true;
    await expect(ambiguous.controller.start(startInput())).rejects.toThrow(/ambiguous/u);
    expect(ambiguous.tabs.updates).toHaveLength(1);
    expect(ambiguous.tabs.removes).toEqual([]);
  });

  it('recovers by exact current command after a later action without exposing session secrets', async () => {
    let nowMs = NOW_MS;
    const { controller, runtime } = setup({ now: () => nowMs });
    const started = await controller.start(startInput());
    const issueInput = runtime.issueInputs[0];
    if (!issueInput) throw new Error('Expected issue input');
    const result: TrustedSignerResult = {
      operation: 'signTransaction',
      address: ADDRESS,
      signedTransactionBase64: TRANSACTION_BASE64,
    };
    runtime.recovered = completedFromIssue(issueInput, result);
    nowMs = 2_000;

    const recovered = await controller.recoverCompleted({
      correlation: started.correlation,
      context: CONTEXT,
      operation: OPERATION,
    });
    expect(recovered.result).toEqual(result);
    expect(runtime.recoverInputs).toEqual([
      {
        requestId: started.correlation.requestId,
        requestDigestHex: started.correlation.requestDigestHex,
        nowMs,
      },
    ]);
    expect(JSON.stringify(recovered)).not.toContain(CAPABILITY);
    expect(JSON.stringify(recovered)).not.toContain(CLAIM_ID);

    const consumed = markTrustedSignerConsumedPendingAck(started.correlation, nowMs);
    await expect(
      controller.acknowledgeDurablyConsumed({
        correlation: consumed,
        context: CONTEXT,
        operation: OPERATION,
        expectedResult: result,
        confirmDurablyConsumed: async () => true,
      }),
    ).resolves.toEqual({ status: 'acknowledged', result });
    expect(runtime.ackInputs).toEqual([
      expect.objectContaining({
        capability: CAPABILITY,
        claimId: CLAIM_ID,
        requestId: REQUEST_ID,
        result,
      }),
    ]);

    runtime.recovered = null;
    const lookupsBeforeRejectedConfirmation = runtime.lookupInputs.length;
    await expect(
      controller.acknowledgeDurablyConsumed({
        correlation: consumed,
        context: CONTEXT,
        operation: OPERATION,
        expectedResult: result,
        confirmDurablyConsumed: async () => {
          throw new Error('outer result authentication failed');
        },
      }),
    ).rejects.toThrow(/authentication failed/u);
    expect(runtime.lookupInputs).toHaveLength(lookupsBeforeRejectedConfirmation);
    await expect(
      controller.acknowledgeDurablyConsumed({
        correlation: consumed,
        context: CONTEXT,
        operation: OPERATION,
        expectedResult: result,
        confirmDurablyConsumed: async () => true,
      }),
    ).resolves.toEqual({ status: 'already_absent', result });
    expect(runtime.ackInputs).toHaveLength(1);
  });

  it('rejects route, document, chain, action, and transaction-kind substitution before ACK', async () => {
    let nowMs = NOW_MS;
    const { controller, runtime } = setup({ now: () => nowMs });
    const started = await controller.start(startInput());
    const issueInput = runtime.issueInputs[0];
    if (!issueInput) throw new Error('Expected issue input');
    const result: TrustedSignerResult = {
      operation: 'signTransaction',
      address: ADDRESS,
      signedTransactionBase64: TRANSACTION_BASE64,
    };
    runtime.recovered = completedFromIssue(issueInput, result);
    nowMs = 2_000;

    const hostileInputs: Array<{
      context: TrustedSignerHandoffMarketplaceContext;
      operation: TrustedSignerHandoffOperation;
    }> = [
      {
        context: {
          ...CONTEXT,
          marketplaceRouteKey: 'https://collectorcrypt.com/assets/solana/changed',
        },
        operation: OPERATION,
      },
      {
        context: { ...CONTEXT, marketplaceDocumentId: 'changed-document' },
        operation: OPERATION,
      },
      {
        context: { ...CONTEXT, chain: 'solana:devnet' },
        operation: OPERATION,
      },
      {
        context: CONTEXT,
        operation: { ...OPERATION, reviewAction: 'cancel' },
      },
      {
        context: CONTEXT,
        operation: { ...OPERATION, transactionKind: 'legacy' },
      },
    ];
    for (const hostile of hostileInputs) {
      await expect(
        controller.recoverCompleted({
          correlation: started.correlation,
          ...hostile,
        }),
      ).rejects.toThrow(/differs/u);
    }
    expect(runtime.ackInputs).toEqual([]);

    const consumed = markTrustedSignerConsumedPendingAck(started.correlation, nowMs);
    await expect(
      controller.acknowledgeDurablyConsumed({
        correlation: consumed,
        context: CONTEXT,
        operation: OPERATION,
        expectedResult: { ...result, signedTransactionBase64: bytesToBase64(new Uint8Array([9])) },
        confirmDurablyConsumed: async () => true,
      }),
    ).rejects.toThrow(/differs/u);
    expect(runtime.ackInputs).toEqual([]);
  });

  it('recovers and ACKs an exact terminal cancellation without exposing secrets', async () => {
    let nowMs = NOW_MS;
    const { controller, runtime } = setup({ now: () => nowMs });
    const started = await controller.start(startInput());
    const issueInput = runtime.issueInputs[0];
    if (!issueInput) throw new Error('Expected issue input');
    runtime.recovered = cancelledFromIssue(issueInput);
    nowMs = 2_001;

    const recovered = await controller.recoverOutcome({
      correlation: started.correlation,
      context: CONTEXT,
      operation: OPERATION,
    });
    expect(recovered).toMatchObject({
      status: 'cancelled',
      cancellation: {
        reason: 'USER_REJECTED',
        cancelledAtMs: 2_000,
        promptStarted: true,
      },
    });
    expect(JSON.stringify(recovered)).not.toContain(CAPABILITY);
    expect(JSON.stringify(recovered)).not.toContain(CLAIM_ID);
    if (recovered.status !== 'cancelled') throw new Error('Expected cancellation');
    const cancelled = markTrustedSignerCancelledPendingAck(
      started.correlation,
      recovered.cancellation,
    );
    await expect(
      controller.acknowledgeDurablyCancelled({
        correlation: cancelled,
        context: CONTEXT,
        operation: OPERATION,
        cancellation: recovered.cancellation,
        confirmDurablyCancelled: async () => true,
      }),
    ).resolves.toEqual({
      status: 'acknowledged',
      cancellation: recovered.cancellation,
    });
    expect(runtime.cancelAckInputs).toEqual([
      expect.objectContaining({
        capability: CAPABILITY,
        claimId: CLAIM_ID,
        reason: 'USER_REJECTED',
        cancelledAtMs: 2_000,
        promptStartedAtMs: 1_500,
      }),
    ]);
  });

  it('bounds a pre-prompt cancellation by the short request expiry', async () => {
    const { controller, runtime } = setup();
    const started = await controller.start(startInput());
    const issueInput = runtime.issueInputs[0];
    if (!issueInput) throw new Error('Expected issue input');
    expect(() =>
      markTrustedSignerCancelledPendingAck(started.correlation, {
        reason: 'WALLET_UNAVAILABLE',
        promptStarted: false,
        cancelledAtMs: issueInput.request.body.expiresAtMs,
      }),
    ).toThrow();
  });
});
