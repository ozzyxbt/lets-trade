import { describe, expect, it } from 'vitest';

import {
  BridgeRequestSchema,
  parseMethodPayload,
  validateBridgeResponseEvent,
} from '../../src/bridge/messages';

const channelId = 'ab'.repeat(32);
const requestId = '3d6f0a3a-9855-4f6e-9aa8-776dbbdf2069';

function successResponse(overrides: Record<string, unknown> = {}): unknown {
  return {
    protocol: 'desk-wallet-bridge',
    version: 1,
    channelId,
    requestId,
    method: 'discoverWallets',
    ok: true,
    result: { wallets: [] },
    ...overrides,
  };
}

describe('bridge protocol', () => {
  it('parses a correlated, unexpired request envelope and method payload', () => {
    const request = BridgeRequestSchema.parse({
      protocol: 'desk-wallet-bridge',
      version: 1,
      channelId,
      requestId,
      method: 'signMessage',
      payload: {
        walletId: 'phantom',
        address: '49DHPHUUkpUkUcsF7CgTTnfJjabQgGzPzZke54vXC197',
        messageBase64: 'REVTS19PRkZFUg==',
      },
      expiresAtMs: Date.now() + 30_000,
    });

    expect(parseMethodPayload(request)).toMatchObject({ walletId: 'phantom' });
  });

  it.each([
    [false, 'https://collectorcrypt.com', channelId, 'WRONG_SOURCE'],
    [true, 'https://evil.example', channelId, 'WRONG_ORIGIN'],
    [true, 'https://collectorcrypt.com', 'cd'.repeat(32), 'WRONG_CHANNEL'],
  ] as const)(
    'rejects source/origin/channel mismatch',
    (sourceIsWindow, eventOrigin, expectedChannel, expectedReason) => {
      expect(
        validateBridgeResponseEvent({
          sourceIsWindow,
          eventOrigin,
          expectedOrigin: 'https://collectorcrypt.com',
          channelId: expectedChannel,
          data: successResponse(),
        }),
      ).toEqual({ accepted: false, reason: expectedReason });
    },
  );

  it('rejects a malformed bridge response instead of coercing it', () => {
    expect(
      validateBridgeResponseEvent({
        sourceIsWindow: true,
        eventOrigin: 'https://collectorcrypt.com',
        expectedOrigin: 'https://collectorcrypt.com',
        channelId,
        data: { ok: true },
      }),
    ).toEqual({ accepted: false, reason: 'INVALID_MESSAGE' });
  });

  it('rejects a response for the wrong pending method or with a malformed method result', () => {
    expect(
      validateBridgeResponseEvent({
        sourceIsWindow: true,
        eventOrigin: 'https://collectorcrypt.com',
        expectedOrigin: 'https://collectorcrypt.com',
        channelId,
        expectedMethod: 'connect',
        data: successResponse(),
      }),
    ).toEqual({ accepted: false, reason: 'INVALID_MESSAGE' });

    expect(
      validateBridgeResponseEvent({
        sourceIsWindow: true,
        eventOrigin: 'https://collectorcrypt.com',
        expectedOrigin: 'https://collectorcrypt.com',
        channelId,
        expectedMethod: 'discoverWallets',
        data: successResponse({ result: { wallets: [{ id: 'forged' }] } }),
      }),
    ).toEqual({ accepted: false, reason: 'INVALID_MESSAGE' });
  });

  it('rejects malformed account and base64 payload boundaries', () => {
    const base = {
      protocol: 'desk-wallet-bridge',
      version: 1,
      channelId,
      requestId,
      method: 'signMessage',
      expiresAtMs: Date.now() + 30_000,
    } as const;
    const invalidAddress = BridgeRequestSchema.parse({
      ...base,
      payload: { walletId: 'phantom', address: 'x'.repeat(32), messageBase64: 'ZGVzaw==' },
    });
    expect(() => parseMethodPayload(invalidAddress)).toThrow(/Solana public key/);

    const invalidBase64 = BridgeRequestSchema.parse({
      ...base,
      payload: {
        walletId: 'phantom',
        address: '49DHPHUUkpUkUcsF7CgTTnfJjabQgGzPzZke54vXC197',
        messageBase64: 'not_base64',
      },
    });
    expect(() => parseMethodPayload(invalidBase64)).toThrow();
  });

  it('refuses a mainnet signing request in the localnet/devnet MVP', () => {
    const request = BridgeRequestSchema.parse({
      protocol: 'desk-wallet-bridge',
      version: 1,
      channelId,
      requestId,
      method: 'signTransaction',
      payload: {
        walletId: 'phantom',
        address: '49DHPHUUkpUkUcsF7CgTTnfJjabQgGzPzZke54vXC197',
        transactionBase64: 'ZGVzaw==',
        transactionKind: 'legacy',
        chain: 'solana:mainnet',
      },
      expiresAtMs: Date.now() + 30_000,
    });
    expect(() => parseMethodPayload(request)).toThrow();
  });
});
