import type { FastifySchema } from 'fastify';

const solanaAddress = { type: 'string', minLength: 32, maxLength: 44 } as const;
const offerHash = { type: 'string', pattern: '^[0-9a-f]{64}$' } as const;
const u64String = { type: 'string', pattern: '^(0|[1-9][0-9]*)$' } as const;
const i64String = { type: 'string', pattern: '^(0|-?[1-9][0-9]*)$' } as const;
const offerStatuses = [
  'draft',
  'open',
  'fill_pending',
  'accepted',
  'stale',
  'expired',
  'cancelled',
  'settled',
] as const;

const nftAsset = {
  type: 'object',
  additionalProperties: false,
  required: ['chain', 'mint', 'standard', 'tokenProgram'],
  properties: {
    chain: { const: 'solana' },
    mint: solanaAddress,
    standard: { const: 'metaplex_nft' },
    tokenProgram: solanaAddress,
  },
} as const;

const offerListItem = {
  type: 'object',
  additionalProperties: false,
  required: [
    'offerHash',
    'maker',
    'taker',
    'get',
    'give',
    'expiry',
    'status',
    'validity',
    'presentation',
    'advisoryValues',
    'createdAt',
    'updatedAt',
  ],
  properties: {
    offerHash,
    maker: solanaAddress,
    taker: { anyOf: [solanaAddress, { type: 'null' }] },
    get: {
      type: 'object',
      additionalProperties: false,
      required: ['type', 'asset'],
      properties: { type: { const: 'nft' }, asset: nftAsset },
    },
    give: {
      type: 'array',
      minItems: 1,
      items: {
        oneOf: [
          {
            type: 'object',
            additionalProperties: false,
            required: ['type', 'asset'],
            properties: { type: { const: 'nft' }, asset: nftAsset },
          },
          {
            type: 'object',
            additionalProperties: false,
            required: ['type', 'mint', 'amount', 'decimals'],
            properties: {
              type: { const: 'spl_token' },
              mint: solanaAddress,
              amount: u64String,
              decimals: { type: 'integer', minimum: 0, maximum: 255 },
            },
          },
        ],
      },
    },
    expiry: i64String,
    status: { enum: offerStatuses },
    validity: {
      type: 'object',
      additionalProperties: false,
      required: ['state', 'reason', 'checkedSlot'],
      properties: {
        state: { enum: ['valid', 'invalid'] },
        reason: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        checkedSlot: { anyOf: [u64String, { type: 'null' }] },
      },
    },
    presentation: {
      type: 'object',
      additionalProperties: false,
      required: ['note', 'marketplace', 'pageUrl'],
      properties: {
        note: { anyOf: [{ type: 'string', maxLength: 140 }, { type: 'null' }] },
        marketplace: {
          anyOf: [{ enum: ['collector_crypt', 'phygitals'] }, { type: 'null' }],
        },
        pageUrl: { anyOf: [{ type: 'string', format: 'uri' }, { type: 'null' }] },
      },
    },
    advisoryValues: { type: 'null' },
    createdAt: { type: 'string' },
    updatedAt: { type: 'string' },
  },
} as const;

export const HEALTH_ROUTE_SCHEMA: FastifySchema = {
  response: {
    200: {
      type: 'object',
      additionalProperties: false,
      required: ['status'],
      properties: { status: { const: 'ok' } },
    },
  },
};

export const READY_ROUTE_SCHEMA: FastifySchema = {
  response: {
    200: {
      type: 'object',
      additionalProperties: false,
      required: ['status', 'checks'],
      properties: {
        status: { const: 'ready' },
        checks: {
          type: 'object',
          additionalProperties: false,
          required: ['database', 'rpc'],
          properties: { database: { const: 'ready' }, rpc: { const: 'ready' } },
        },
      },
    },
  },
};

export const CONFIG_ROUTE_SCHEMA: FastifySchema = {
  response: {
    200: {
      type: 'object',
      additionalProperties: false,
      required: [
        'chain',
        'cluster',
        'clusterGenesisHash',
        'programId',
        'usdcMint',
        'allowedTokenPrograms',
        'maxGiveNfts',
        'maxOfferTtlSeconds',
        'feeBps',
        'commitment',
        'finality',
      ],
      properties: {
        chain: { const: 'solana' },
        cluster: { enum: ['localnet', 'devnet'] },
        clusterGenesisHash: solanaAddress,
        programId: solanaAddress,
        usdcMint: solanaAddress,
        allowedTokenPrograms: { type: 'array', minItems: 1, items: solanaAddress },
        maxGiveNfts: { type: 'integer', minimum: 0 },
        maxOfferTtlSeconds: { type: 'integer', minimum: 1 },
        feeBps: { const: 0 },
        commitment: { enum: ['confirmed', 'finalized'] },
        finality: { const: 'finalized' },
      },
    },
  },
};

export const LIST_OFFERS_ROUTE_SCHEMA: FastifySchema = {
  querystring: {
    type: 'object',
    additionalProperties: false,
    required: ['chain', 'mint'],
    properties: {
      chain: { const: 'solana' },
      mint: solanaAddress,
      status: { enum: offerStatuses },
      cursor: { type: 'string', minLength: 1, maxLength: 1024 },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
    },
  },
  response: {
    200: {
      type: 'object',
      additionalProperties: false,
      required: ['items', 'nextCursor'],
      properties: {
        items: { type: 'array', items: offerListItem },
        nextCursor: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      },
    },
  },
};

export const OFFER_DETAIL_ROUTE_SCHEMA: FastifySchema = {
  params: {
    type: 'object',
    additionalProperties: false,
    required: ['offerHash'],
    properties: { offerHash },
  },
  response: {
    200: {
      ...offerListItem,
      required: [
        ...offerListItem.required,
        'canonicalBytesBase64',
        'makerSignatureBase58',
        'sourceAccounts',
      ],
      properties: {
        ...offerListItem.properties,
        canonicalBytesBase64: { type: 'string', minLength: 1 },
        makerSignatureBase58: { type: 'string', minLength: 64, maxLength: 88 },
        sourceAccounts: {
          type: 'object',
          additionalProperties: false,
          required: ['giveNfts'],
          properties: {
            giveNfts: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['mint', 'tokenAccount'],
                properties: { mint: solanaAddress, tokenAccount: solanaAddress },
              },
            },
            usdcTokenAccount: solanaAddress,
          },
        },
      },
    },
  },
};

const createOfferResponse = {
  type: 'object',
  additionalProperties: false,
  required: ['offerHash', 'status', 'validity', 'createdAt'],
  properties: {
    offerHash,
    status: { enum: offerStatuses },
    validity: {
      type: 'object',
      additionalProperties: false,
      required: ['chain', 'checkedAt'],
      properties: { chain: { const: 'valid' }, checkedAt: { type: 'string' } },
    },
    createdAt: { type: 'string' },
  },
} as const;

export const CREATE_OFFER_ROUTE_SCHEMA: FastifySchema = {
  body: {
    type: 'object',
    additionalProperties: false,
    required: ['canonicalBytesBase64', 'makerSignatureBase58', 'sourceAccounts', 'idempotencyKey'],
    properties: {
      canonicalBytesBase64: { type: 'string', minLength: 1, maxLength: 12_000 },
      makerSignatureBase58: { type: 'string', minLength: 64, maxLength: 88 },
      sourceAccounts: {
        type: 'object',
        additionalProperties: false,
        required: ['giveNfts'],
        properties: {
          giveNfts: {
            type: 'array',
            maxItems: 64,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['mint', 'tokenAccount'],
              properties: { mint: solanaAddress, tokenAccount: solanaAddress },
            },
          },
          usdcTokenAccount: solanaAddress,
        },
      },
      presentation: {
        type: 'object',
        additionalProperties: false,
        properties: {
          note: { type: 'string', maxLength: 140 },
          marketplace: { enum: ['collector_crypt', 'phygitals'] },
          pageUrl: { type: 'string', format: 'uri', maxLength: 2048 },
        },
      },
      idempotencyKey: { type: 'string', format: 'uuid' },
    },
  },
  response: { 200: createOfferResponse, 201: createOfferResponse },
};
