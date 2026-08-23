import { describe, expect, it, vi } from 'vitest';

import {
  DeskApiClient,
  DeskApiError,
  DeskApiProtocolError,
  DeskApiTransportError,
} from './client.js';

const ADDRESS = [
  '11111111111111111111111111111111',
  '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi',
  '8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR',
  'CktRuQ2mttgRGkXJtyksdKHjUdc2C4TgDzyB98oEzy8',
] as const;

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function listResponse(amount: unknown = '18446744073709551615') {
  return {
    items: [
      {
        offerHash: 'ab'.repeat(32),
        maker: ADDRESS[0],
        taker: null,
        get: {
          type: 'nft',
          asset: {
            chain: 'solana',
            mint: ADDRESS[1],
            standard: 'metaplex_nft',
            tokenProgram: ADDRESS[2],
          },
        },
        give: [{ type: 'spl_token', mint: ADDRESS[3], amount, decimals: 6 }],
        expiry: '2000000000',
        status: 'open',
        validity: { state: 'valid', reason: null, checkedSlot: '42' },
        presentation: { note: null, marketplace: null, pageUrl: null },
        advisoryValues: null,
        createdAt: '2026-08-24T00:00:00.000Z',
        updatedAt: '2026-08-24T00:00:00.000Z',
      },
    ],
    nextCursor: null,
  };
}

describe('DeskApiClient', () => {
  it('builds an exact-mint query and preserves token amounts as decimal strings', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(listResponse()));
    const client = new DeskApiClient({ baseUrl: 'https://api.example/', fetch: fetchMock });
    const response = await client.listOffers({ mint: ADDRESS[1], status: 'open', limit: 20 });
    expect(response.items[0]?.give[0]).toMatchObject({
      type: 'spl_token',
      amount: '18446744073709551615',
    });
    const calledUrl = fetchMock.mock.calls[0]?.[0];
    expect(calledUrl?.toString()).toBe(
      `https://api.example/v1/offers?chain=solana&mint=${ADDRESS[1]}&status=open&limit=20`,
    );
  });

  it('fails closed when a success response uses a JS number for a token amount', async () => {
    const client = new DeskApiClient({
      baseUrl: 'https://api.example',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(listResponse(123))),
    });
    await expect(client.listOffers({ mint: ADDRESS[1] })).rejects.toBeInstanceOf(
      DeskApiProtocolError,
    );
  });

  it('fails closed when a response attributes an arbitrary page URL to a marketplace', async () => {
    const response = listResponse();
    const maliciousResponse = {
      ...response,
      items: response.items.map((item) => ({
        ...item,
        presentation: {
          note: null,
          marketplace: 'collector_crypt',
          pageUrl: 'https://attacker.example/assets/target',
        },
      })),
    };
    const client = new DeskApiClient({
      baseUrl: 'https://api.example',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(maliciousResponse)),
    });
    await expect(client.listOffers({ mint: ADDRESS[1] })).rejects.toBeInstanceOf(
      DeskApiProtocolError,
    );
  });

  it('surfaces only a valid standard error envelope', async () => {
    const client = new DeskApiClient({
      baseUrl: 'https://api.example',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        jsonResponse(
          {
            error: {
              code: 'OFFER_NOT_FOUND',
              message: 'No offer exists with that hash.',
              retryable: false,
              requestId: 'req_test',
              details: {},
            },
          },
          404,
        ),
      ),
    });
    const error = await client.getOffer('ab'.repeat(32)).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(DeskApiError);
    expect((error as DeskApiError).envelope.error.code).toBe('OFFER_NOT_FOUND');
  });

  it('distinguishes transport failures and malformed server envelopes', async () => {
    const offline = new DeskApiClient({
      baseUrl: 'https://api.example',
      fetch: vi.fn<typeof fetch>().mockRejectedValue(new Error('offline')),
    });
    await expect(offline.health()).rejects.toBeInstanceOf(DeskApiTransportError);

    const malformed = new DeskApiClient({
      baseUrl: 'https://api.example',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ message: 'oops' }, 500)),
    });
    await expect(malformed.health()).rejects.toBeInstanceOf(DeskApiProtocolError);
  });
});
