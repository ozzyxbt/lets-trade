import { describe, expect, it, vi } from 'vitest';

import {
  DeskApiClient,
  DeskApiError,
  DeskApiProtocolError,
  DeskApiTransportError,
} from './client.js';
import { encodeSignedIntent } from './signed-intents.js';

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

  it('accepts arbitrary open-source marketplace slugs with HTTPS URLs and rejects HTTP URLs', async () => {
    const response = listResponse();
    const customMarketplaceResponse = {
      ...response,
      items: response.items.map((item) => ({
        ...item,
        presentation: {
          note: 'Open marketplace swap',
          marketplace: 'slab_exchange',
          pageUrl: 'https://slab-exchange.example/cards/charizard-psa10',
        },
      })),
    };
    const client = new DeskApiClient({
      baseUrl: 'https://api.example',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(customMarketplaceResponse)),
    });
    const parsed = await client.listOffers({ mint: ADDRESS[1] });
    expect(parsed.items[0]?.presentation.marketplace).toBe('slab_exchange');

    const insecureClient = new DeskApiClient({
      baseUrl: 'https://api.example',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        jsonResponse({
          ...response,
          items: response.items.map((item) => ({
            ...item,
            presentation: {
              note: null,
              marketplace: 'slab_exchange',
              pageUrl: 'http://slab-exchange.example/cards/charizard',
            },
          })),
        }),
      ),
    });
    await expect(insecureClient.listOffers({ mint: ADDRESS[1] })).rejects.toBeInstanceOf(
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

  it('preserves the exact ordered lookup snapshot and rejects duplicate table entries', async () => {
    const item = listResponse().items[0]!;
    const detail = {
      ...item,
      canonicalBytesBase64: 'AQ==',
      makerSignatureBase58: '1'.repeat(64),
      sourceAccounts: { giveNfts: [] },
      lookupTable: { address: ADDRESS[0], addresses: [ADDRESS[1], ADDRESS[2]] },
    };
    const client = new DeskApiClient({
      baseUrl: 'https://api.example',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(detail)),
    });
    await expect(client.getOffer('ab'.repeat(32))).resolves.toMatchObject({
      lookupTable: detail.lookupTable,
    });

    const duplicateClient = new DeskApiClient({
      baseUrl: 'https://api.example',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        jsonResponse({
          ...detail,
          lookupTable: { address: ADDRESS[0], addresses: [ADDRESS[1], ADDRESS[1]] },
        }),
      ),
    });
    await expect(duplicateClient.getOffer('ab'.repeat(32))).rejects.toBeInstanceOf(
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

  it('uses the exact lifecycle endpoint paths, verbs, query values, and strict response schemas', async () => {
    const signature = '1'.repeat(64);
    const timestamp = '1787529600';
    const common = {
      intentVersion: 1 as const,
      chain: 'solana' as const,
      clusterGenesisHash: ADDRESS[1],
      programId: ADDRESS[2],
      signer: ADDRESS[0],
      issuedAtUnix: timestamp,
      expiresAtUnix: '1787529900',
      signatureBase58: signature,
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          observation: 'unverified',
          txSignature: signature,
          status: 'open',
          statusCommitment: 'finalized',
          createdAt: '2026-08-24T00:00:00.000Z',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          attemptId: 'ab'.repeat(32),
          observation: 'unverified',
          state: 'client_submitted',
          txSignature: signature,
          status: 'open',
          statusCommitment: null,
          createdAt: '2026-08-24T00:00:00.000Z',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          owner: ADDRESS[0],
          mint: ADDRESS[1],
          acceptingOffers: true,
          updatedAt: '2026-08-24T00:00:00.000Z',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          items: [
            {
              mint: ADDRESS[1],
              collectionMint: null,
              collectionVerified: false,
              standard: 'metaplex_nft',
              tokenProgram: ADDRESS[2],
              metadataJson: null,
              owner: ADDRESS[0],
              ownerSlot: '42',
              capability: 'classic_nft',
              allowlisted: true,
              updatedAt: '2026-08-24T00:00:00.000Z',
            },
          ],
          nextCursor: null,
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ items: [], nextCursor: null }))
      .mockResolvedValueOnce(jsonResponse({ items: [] }));
    const client = new DeskApiClient({ baseUrl: 'https://api.example', fetch: fetchMock });
    const offerHash = 'ab'.repeat(32);
    await client.recordCancelObservation(offerHash, {
      ...common,
      action: 'cancel_observation',
      offerHash,
      txSignature: signature,
      nonce: '76b76b0f-7204-4472-b205-7e543f301083',
    });
    await client.recordOfferAttempt(offerHash, {
      ...common,
      action: 'offer_attempt',
      offerHash,
      txSignature: signature,
      outcome: 'submitted',
      errorCode: null,
      nonce: '74772425-0a4a-41e7-870c-b16afd39c8bc',
    });
    await client.setAssetPreference(ADDRESS[1], {
      ...common,
      action: 'asset_preference',
      mint: ADDRESS[1],
      acceptingOffers: true,
      nonce: '41a04d25-79a8-4ff2-aa17-61ddac828904',
    });
    await client.listAssets({ owner: ADDRESS[0], allowlisted: true, limit: 20 });
    await client.listInbox({ address: ADDRESS[0], limit: 20 });
    await client.listAssetPreferences(ADDRESS[0]);

    expect(fetchMock.mock.calls.map(([url, init]) => [url.toString(), init?.method])).toEqual([
      [`https://api.example/v1/offers/${offerHash}/cancel-observation`, 'POST'],
      [`https://api.example/v1/offers/${offerHash}/attempts`, 'POST'],
      [`https://api.example/v1/assets/${ADDRESS[1]}/preferences`, 'PUT'],
      [`https://api.example/v1/assets?owner=${ADDRESS[0]}&allowlisted=true&limit=20`, 'GET'],
      [`https://api.example/v1/inbox?address=${ADDRESS[0]}&limit=20`, 'GET'],
      [`https://api.example/v1/assets/preferences?address=${ADDRESS[0]}`, 'GET'],
    ]);
  });

  it('pins the public signed-intent byte layout', () => {
    const bytes = encodeSignedIntent({
      intentVersion: 1,
      action: 'asset_preference',
      chain: 'solana',
      clusterGenesisHash: ADDRESS[1],
      programId: ADDRESS[2],
      signer: ADDRESS[0],
      mint: ADDRESS[3],
      acceptingOffers: true,
      issuedAtUnix: '1787529600',
      expiresAtUnix: '1787529900',
      nonce: '41a04d25-79a8-4ff2-aa17-61ddac828904',
    });
    expect(new TextDecoder().decode(bytes)).toBe(
      `DESK_SIGNED_INTENT\u0000[1,"asset_preference","solana","${ADDRESS[1]}","${ADDRESS[2]}","${ADDRESS[0]}","${ADDRESS[3]}",true,"1787529600","1787529900","41a04d25-79a8-4ff2-aa17-61ddac828904"]`,
    );
  });
});
