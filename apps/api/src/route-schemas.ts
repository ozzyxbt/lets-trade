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

const lookupTableSnapshot = {
  type: 'object',
  additionalProperties: false,
  required: ['address', 'addresses'],
  properties: {
    address: solanaAddress,
    addresses: {
      type: 'array',
      minItems: 1,
      maxItems: 256,
      uniqueItems: true,
      items: solanaAddress,
    },
  },
} as const;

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
          anyOf: [{ type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,63}$' }, { type: 'null' }],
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
        'lookupTable',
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
        lookupTable: { anyOf: [lookupTableSnapshot, { type: 'null' }] },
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
    required: [
      'canonicalBytesBase64',
      'makerSignatureBase58',
      'sourceAccounts',
      'lookupTable',
      'idempotencyKey',
    ],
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
      lookupTable: lookupTableSnapshot,
      presentation: {
        type: 'object',
        additionalProperties: false,
        properties: {
          note: { type: 'string', maxLength: 140 },
          marketplace: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,63}$' },
          pageUrl: { type: 'string', format: 'uri', maxLength: 2048 },
        },
      },
      idempotencyKey: { type: 'string', format: 'uuid' },
    },
  },
  response: { 200: createOfferResponse, 201: createOfferResponse },
};

const signedIntentCommonProperties = {
  intentVersion: { const: 1 },
  chain: { const: 'solana' },
  clusterGenesisHash: solanaAddress,
  programId: solanaAddress,
  signer: solanaAddress,
  issuedAtUnix: u64String,
  expiresAtUnix: u64String,
  nonce: { type: 'string', format: 'uuid' },
  signatureBase58: { type: 'string', minLength: 64, maxLength: 88 },
} as const;

const signedIntentRequired = [
  'intentVersion',
  'action',
  'chain',
  'clusterGenesisHash',
  'programId',
  'signer',
  'issuedAtUnix',
  'expiresAtUnix',
  'nonce',
  'signatureBase58',
] as const;

const transactionSignature = { type: 'string', minLength: 64, maxLength: 88 } as const;

const observationStatusResponse = {
  type: 'object',
  additionalProperties: false,
  required: ['observation', 'txSignature', 'status', 'statusCommitment', 'createdAt'],
  properties: {
    observation: { const: 'unverified' },
    txSignature: transactionSignature,
    status: { enum: offerStatuses },
    statusCommitment: {
      anyOf: [{ enum: ['processed', 'confirmed', 'finalized'] }, { type: 'null' }],
    },
    createdAt: { type: 'string' },
  },
} as const;

export const CANCEL_OBSERVATION_ROUTE_SCHEMA: FastifySchema = {
  params: OFFER_DETAIL_ROUTE_SCHEMA.params,
  body: {
    type: 'object',
    additionalProperties: false,
    required: [...signedIntentRequired, 'offerHash', 'txSignature'],
    properties: {
      ...signedIntentCommonProperties,
      action: { const: 'cancel_observation' },
      offerHash,
      txSignature: transactionSignature,
    },
  },
  response: { 200: observationStatusResponse, 202: observationStatusResponse },
};

const attemptResponse = {
  type: 'object',
  additionalProperties: false,
  required: [
    'attemptId',
    'observation',
    'state',
    'txSignature',
    'status',
    'statusCommitment',
    'createdAt',
  ],
  properties: {
    attemptId: { type: 'string', pattern: '^[0-9a-f]{64}$' },
    observation: { const: 'unverified' },
    state: { enum: ['client_submitted', 'client_failed'] },
    txSignature: transactionSignature,
    status: { enum: offerStatuses },
    statusCommitment: {
      anyOf: [{ enum: ['processed', 'confirmed', 'finalized'] }, { type: 'null' }],
    },
    createdAt: { type: 'string' },
  },
} as const;

export const OFFER_ATTEMPT_ROUTE_SCHEMA: FastifySchema = {
  params: OFFER_DETAIL_ROUTE_SCHEMA.params,
  body: {
    type: 'object',
    additionalProperties: false,
    required: [...signedIntentRequired, 'offerHash', 'txSignature', 'outcome', 'errorCode'],
    properties: {
      ...signedIntentCommonProperties,
      action: { const: 'offer_attempt' },
      offerHash,
      txSignature: transactionSignature,
      outcome: { enum: ['submitted', 'failed'] },
      errorCode: {
        anyOf: [{ type: 'string', pattern: '^[A-Z0-9_]{1,64}$' }, { type: 'null' }],
      },
    },
  },
  response: { 200: attemptResponse, 202: attemptResponse },
};

export const INBOX_ROUTE_SCHEMA: FastifySchema = {
  querystring: {
    type: 'object',
    additionalProperties: false,
    required: ['address'],
    properties: {
      address: solanaAddress,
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
        items: {
          type: 'array',
          items: {
            ...offerListItem,
            required: [...offerListItem.required, 'direction'],
            properties: {
              ...offerListItem.properties,
              direction: { enum: ['inbound', 'outbound'] },
            },
          },
        },
        nextCursor: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      },
    },
  },
};

const assetItem = {
  type: 'object',
  additionalProperties: false,
  required: [
    'mint',
    'collectionMint',
    'collectionVerified',
    'standard',
    'tokenProgram',
    'metadataJson',
    'owner',
    'ownerSlot',
    'capability',
    'allowlisted',
    'updatedAt',
  ],
  properties: {
    mint: solanaAddress,
    collectionMint: { anyOf: [solanaAddress, { type: 'null' }] },
    collectionVerified: { type: 'boolean' },
    standard: { type: 'string', minLength: 1 },
    tokenProgram: solanaAddress,
    metadataJson: {},
    owner: { anyOf: [solanaAddress, { type: 'null' }] },
    ownerSlot: { anyOf: [u64String, { type: 'null' }] },
    capability: { type: 'string', minLength: 1 },
    allowlisted: { type: 'boolean' },
    updatedAt: { type: 'string' },
  },
} as const;

export const LIST_ASSETS_ROUTE_SCHEMA: FastifySchema = {
  querystring: {
    type: 'object',
    additionalProperties: false,
    required: ['owner'],
    properties: {
      owner: solanaAddress,
      allowlisted: { enum: ['true', 'false'] },
      collections: { type: 'string', minLength: 32, maxLength: 1024 },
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
        items: { type: 'array', items: assetItem },
        nextCursor: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      },
    },
  },
};

const preferenceResponse = {
  type: 'object',
  additionalProperties: false,
  required: ['owner', 'mint', 'acceptingOffers', 'updatedAt'],
  properties: {
    owner: solanaAddress,
    mint: solanaAddress,
    acceptingOffers: { type: 'boolean' },
    updatedAt: { type: 'string' },
  },
} as const;

export const PUT_ASSET_PREFERENCE_ROUTE_SCHEMA: FastifySchema = {
  params: {
    type: 'object',
    additionalProperties: false,
    required: ['mint'],
    properties: { mint: solanaAddress },
  },
  body: {
    type: 'object',
    additionalProperties: false,
    required: [...signedIntentRequired, 'mint', 'acceptingOffers'],
    properties: {
      ...signedIntentCommonProperties,
      action: { const: 'asset_preference' },
      mint: solanaAddress,
      acceptingOffers: { type: 'boolean' },
    },
  },
  response: { 200: preferenceResponse, 201: preferenceResponse },
};

export const LIST_ASSET_PREFERENCES_ROUTE_SCHEMA: FastifySchema = {
  querystring: {
    type: 'object',
    additionalProperties: false,
    required: ['address'],
    properties: { address: solanaAddress },
  },
  response: {
    200: {
      type: 'object',
      additionalProperties: false,
      required: ['items'],
      properties: { items: { type: 'array', items: preferenceResponse } },
    },
  },
};
