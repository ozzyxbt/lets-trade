import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';

import { MemoryDeskRepository, type StoredAsset } from '@desk/db';
import {
  bytesToBase64,
  encodeBase58,
  encodeCanonicalOffer,
  type CanonicalOfferInput,
} from '@desk/domain';
import { afterEach, describe, expect, it } from 'vitest';

import type { OfferChainValidator } from './chain-validator.js';
import type { ApiRuntimeConfig } from './config.js';
import { buildApiServer } from './server.js';
import { encodeSignedIntent, type SignedIntentPayload } from './signed-intents.js';
import { createCanonicalOfferSignatureEnvelope } from './signature.js';

const ADDRESS = [
  '11111111111111111111111111111111',
  '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi',
  '8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR',
  'CktRuQ2mttgRGkXJtyksdKHjUdc2C4TgDzyB98oEzy8',
  'GgBaCs3NCBuZN12kCJgAW63ydqohFkHEdfdEXBPzLHq',
  'LbUiWL3xVV8hTFYBVdbTNrpDo41NKS6o3LHHuDzjfcY',
  'QWmroo4YnnMqYW3cnxWkFdaTxGD3P7vMSzwMHGbUzwF',
  'US517G5965aydkZ46HS38QLi7UQiSojurfbQfKCELFx',
] as const;

const NOW = new Date('2026-08-24T00:00:00.000Z');
const CHAIN_UNIX = '2000000000';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

const config: ApiRuntimeConfig = {
  cluster: 'localnet',
  clusterGenesisHash: ADDRESS[1],
  programId: ADDRESS[2],
  usdcMint: ADDRESS[6],
  allowedTokenPrograms: [TOKEN_PROGRAM],
  maxGiveNfts: 4,
  maxOfferTtlSeconds: 3600,
  idempotencyTtlSeconds: 3600,
  offerRateLimitPerIpHour: 100,
  offerRateLimitPerMakerHour: 100,
  offerRateLimitPerAssetHour: 100,
  offerRateLimitPerMakerAssetHour: 100,
  allowedOrigins: ['chrome-extension://unit-test'],
  feeBps: 0,
  commitment: 'confirmed',
  finality: 'finalized',
};

const unitValidator: OfferChainValidator = {
  async checkHealth() {
    return true;
  },
  async validateForCreation() {
    return {
      checkedAt: NOW.toISOString(),
      checkedSlot: '42',
      chainUnix: CHAIN_UNIX,
      minNonce: '0',
      usdcDecimals: 6,
    };
  },
};

function signedRequest(overrides: { readonly note?: string; readonly getMint?: string } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const maker = encodeBase58(new Uint8Array(spki.subarray(spki.length - 32)));
  const canonical: CanonicalOfferInput = {
    version: 1,
    chain: 'solana',
    clusterGenesisHash: config.clusterGenesisHash,
    programId: config.programId,
    maker,
    taker: null,
    get: [
      {
        type: 'nft',
        mint: overrides.getMint ?? ADDRESS[3],
        tokenProgram: TOKEN_PROGRAM,
        amount: '1',
      },
    ],
    give: [
      { type: 'nft', mint: ADDRESS[4], tokenProgram: TOKEN_PROGRAM, amount: '1' },
      { type: 'spl_token', mint: config.usdcMint, amountBaseUnits: '18446744073709551615' },
    ],
    expiryUnix: (BigInt(CHAIN_UNIX) + 300n).toString(),
    nonce: '0',
    salt: '12'.repeat(32),
  };
  const canonicalBytes = encodeCanonicalOffer(canonical);
  const offerSignatureEnvelope = createCanonicalOfferSignatureEnvelope(canonicalBytes);
  const signature = sign(null, offerSignatureEnvelope, privateKey);
  return {
    canonicalBytes,
    privateKey,
    maker,
    body: {
      canonicalBytesBase64: bytesToBase64(canonicalBytes),
      makerSignatureBase58: encodeBase58(new Uint8Array(signature)),
      sourceAccounts: {
        giveNfts: [{ mint: ADDRESS[4], tokenAccount: ADDRESS[7] }],
        usdcTokenAccount: ADDRESS[0],
      },
      lookupTable: {
        address: ADDRESS[5],
        addresses: [ADDRESS[1], ADDRESS[2]],
      },
      presentation: {
        note: overrides.note ?? 'Trade proposal',
        marketplace: 'collector_crypt' as const,
        pageUrl: 'https://collectorcrypt.com/assets/solana/target',
      },
      idempotencyKey: '72f91f3c-1183-4c9e-8581-4b85a6d22bd0',
    },
  };
}

const servers: ReturnType<typeof buildApiServer>[] = [];

function createServer(
  options: {
    readonly validator?: OfferChainValidator;
    readonly assets?: readonly StoredAsset[];
    readonly config?: ApiRuntimeConfig;
    readonly repository?: MemoryDeskRepository;
  } = {},
) {
  const repository =
    options.repository ??
    new MemoryDeskRepository({
      now: () => NOW,
      assets: options.assets ?? [],
    });
  const server = buildApiServer({
    repository,
    validator: options.validator ?? unitValidator,
    config: options.config ?? config,
    logger: false,
    now: () => NOW,
  });
  servers.push(server);
  return server;
}

function wallet() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  return {
    address: encodeBase58(new Uint8Array(spki.subarray(spki.length - 32))),
    privateKey,
  };
}

function signedIntent<T extends SignedIntentPayload>(intent: T, privateKey: KeyObject) {
  const signature = sign(null, encodeSignedIntent(intent), privateKey);
  return { ...intent, signatureBase58: encodeBase58(new Uint8Array(signature)) };
}

function intentTime() {
  const issuedAtUnix = Math.floor(NOW.getTime() / 1000).toString();
  return {
    issuedAtUnix,
    expiresAtUnix: (BigInt(issuedAtUnix) + 300n).toString(),
  };
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe('Fastify API v1', () => {
  it('serves health, readiness, and non-secret protocol config', async () => {
    const server = createServer();
    expect((await server.inject({ method: 'GET', url: '/health' })).json()).toEqual({
      status: 'ok',
    });
    expect((await server.inject({ method: 'GET', url: '/ready' })).json()).toMatchObject({
      status: 'ready',
    });
    const publicConfig = (await server.inject({ method: 'GET', url: '/v1/config' })).json();
    expect(publicConfig).toMatchObject({ feeBps: 0, programId: config.programId });
    expect(JSON.stringify(publicConfig)).not.toContain('DATABASE_URL');
  });

  it('publishes a signed offer idempotently and reads it by exact mint/hash', async () => {
    let validationCalls = 0;
    const oneShotValidator: OfferChainValidator = {
      async checkHealth() {
        return true;
      },
      async validateForCreation(input) {
        validationCalls += 1;
        if (validationCalls > 1) throw new Error('exact replay was revalidated');
        return unitValidator.validateForCreation(input);
      },
    };
    const server = createServer({
      validator: oneShotValidator,
      config: {
        ...config,
        offerRateLimitPerIpHour: 100,
        offerRateLimitPerMakerHour: 1,
        offerRateLimitPerAssetHour: 1,
        offerRateLimitPerMakerAssetHour: 1,
      },
    });
    const request = signedRequest();
    const first = await server.inject({ method: 'POST', url: '/v1/offers', payload: request.body });
    expect(first.statusCode).toBe(201);
    const created = first.json<{ offerHash: string; status: string }>();
    expect(created).toMatchObject({
      offerHash: createHash('sha256').update(request.canonicalBytes).digest('hex'),
      status: 'open',
    });

    const replay = await server.inject({
      method: 'POST',
      url: '/v1/offers',
      payload: request.body,
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(first.json());
    expect(validationCalls).toBe(1);

    const naturalReplay = await server.inject({
      method: 'POST',
      url: '/v1/offers',
      payload: {
        ...request.body,
        idempotencyKey: '6a8e9d8f-900c-4aaa-a519-d0ea00baaa1b',
      },
    });
    expect(naturalReplay.statusCode).toBe(200);
    expect(naturalReplay.json()).toEqual(first.json());
    expect(validationCalls).toBe(1);

    const reboundKeyConflict = await server.inject({
      method: 'POST',
      url: '/v1/offers',
      payload: {
        ...request.body,
        presentation: { ...request.body.presentation, note: 'Reused bound key' },
        idempotencyKey: '6a8e9d8f-900c-4aaa-a519-d0ea00baaa1b',
      },
    });
    expect(reboundKeyConflict.statusCode).toBe(409);
    expect(reboundKeyConflict.json()).toMatchObject({
      error: { code: 'IDEMPOTENCY_KEY_REUSED' },
    });
    expect(validationCalls).toBe(1);

    const changedPresentation = await server.inject({
      method: 'POST',
      url: '/v1/offers',
      payload: {
        ...request.body,
        presentation: { ...request.body.presentation, note: 'Changed replay metadata' },
        idempotencyKey: '5dc9d63a-3536-40aa-b487-85388aa23e04',
      },
    });
    expect(changedPresentation.statusCode).toBe(409);
    expect(changedPresentation.json()).toMatchObject({
      error: { code: 'OFFER_REPLAY_MISMATCH' },
    });
    expect(validationCalls).toBe(1);

    const changedLookupTable = await server.inject({
      method: 'POST',
      url: '/v1/offers',
      payload: {
        ...request.body,
        lookupTable: {
          ...request.body.lookupTable,
          addresses: [request.body.lookupTable.addresses[0], ADDRESS[3]],
        },
        idempotencyKey: '14e96e9a-b62b-48e9-bbda-22fdceef7b1b',
      },
    });
    expect(changedLookupTable.statusCode).toBe(409);
    expect(changedLookupTable.json()).toMatchObject({
      error: { code: 'OFFER_REPLAY_MISMATCH' },
    });
    expect(validationCalls).toBe(1);

    const list = await server.inject({
      method: 'GET',
      url: `/v1/offers?chain=solana&mint=${ADDRESS[3]}&status=open`,
    });
    expect(list.statusCode).toBe(200);
    const listed = list.json<{ items: { offerHash: string; give: unknown[] }[] }>();
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]?.offerHash).toBe(created.offerHash);
    expect(JSON.stringify(listed.items[0]?.give)).toContain('18446744073709551615');

    const nearMint = await server.inject({
      method: 'GET',
      url: `/v1/offers?chain=solana&mint=${ADDRESS[4]}&status=open`,
    });
    expect(nearMint.json<{ items: unknown[] }>().items).toHaveLength(0);

    const detail = await server.inject({
      method: 'GET',
      url: `/v1/offers/${created.offerHash}`,
    });
    expect(detail.json()).toMatchObject({
      canonicalBytesBase64: request.body.canonicalBytesBase64,
      makerSignatureBase58: request.body.makerSignatureBase58,
      lookupTable: request.body.lookupTable,
    });
  });

  it('fails one of two concurrent mismatched creations after both clear replay preflight', async () => {
    let validationCalls = 0;
    let releaseValidation!: () => void;
    const bothValidating = new Promise<void>((resolve) => {
      releaseValidation = resolve;
    });
    const barrierValidator: OfferChainValidator = {
      async checkHealth() {
        return true;
      },
      async validateForCreation(input) {
        validationCalls += 1;
        if (validationCalls === 2) releaseValidation();
        await bothValidating;
        return unitValidator.validateForCreation(input);
      },
    };
    const server = createServer({ validator: barrierValidator });
    const request = signedRequest();

    const [first, second] = await Promise.all([
      server.inject({ method: 'POST', url: '/v1/offers', payload: request.body }),
      server.inject({
        method: 'POST',
        url: '/v1/offers',
        payload: {
          ...request.body,
          presentation: { ...request.body.presentation, note: 'Concurrent mismatch' },
          idempotencyKey: '6a8e9d8f-900c-4aaa-a519-d0ea00baaa1b',
        },
      }),
    ]);

    expect(validationCalls).toBe(2);
    expect([first.statusCode, second.statusCode].sort()).toEqual([201, 409]);
    const conflict = first.statusCode === 409 ? first : second;
    expect(conflict.json()).toMatchObject({ error: { code: 'OFFER_REPLAY_MISMATCH' } });
  });

  it('rejects signature substitution before insertion', async () => {
    const server = createServer();
    const request = signedRequest();
    const other = signedRequest();
    const response = await server.inject({
      method: 'POST',
      url: '/v1/offers',
      payload: { ...request.body, makerSignatureBase58: other.body.makerSignatureBase58 },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({
      error: { code: 'INVALID_OFFER_SIGNATURE', retryable: false, requestId: expect.any(String) },
    });
    const hash = createHash('sha256').update(request.canonicalBytes).digest('hex');
    expect((await server.inject({ method: 'GET', url: `/v1/offers/${hash}` })).statusCode).toBe(
      404,
    );
  });

  it('charges the ingress IP quota before canonical parsing or signature verification', async () => {
    const server = createServer({ config: { ...config, offerRateLimitPerIpHour: 1 } });
    const request = signedRequest();
    const malformed = await server.inject({
      method: 'POST',
      url: '/v1/offers',
      payload: { ...request.body, canonicalBytesBase64: 'AQ==' },
    });
    expect(malformed.json()).toMatchObject({ error: { code: 'INVALID_CANONICAL_OFFER' } });
    const limited = await server.inject({
      method: 'POST',
      url: '/v1/offers',
      payload: request.body,
    });
    expect(limited.statusCode).toBe(429);
  });

  it('rejects the legacy signature over raw canonical bytes', async () => {
    const server = createServer();
    const request = signedRequest();
    const legacySignature = sign(null, Buffer.from(request.canonicalBytes), request.privateKey);
    const response = await server.inject({
      method: 'POST',
      url: '/v1/offers',
      payload: {
        ...request.body,
        makerSignatureBase58: encodeBase58(new Uint8Array(legacySignature)),
      },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ error: { code: 'INVALID_OFFER_SIGNATURE' } });
  });

  it('rejects non-canonical bytes, unknown fields, unsafe notes, and source mismatches', async () => {
    const server = createServer();
    const request = signedRequest();
    const malformed = request.canonicalBytes.slice();
    malformed[0] = malformed[0]! ^ 0xff;
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/v1/offers',
          payload: { ...request.body, canonicalBytesBase64: bytesToBase64(malformed) },
        })
      ).json(),
    ).toMatchObject({ error: { code: 'INVALID_CANONICAL_OFFER' } });

    const unsafeNote = await server.inject({
      method: 'POST',
      url: '/v1/offers',
      payload: { ...request.body, presentation: { note: '<img onerror=alert(1)>' } },
    });
    expect(unsafeNote.statusCode).toBe(400);
    expect(unsafeNote.json()).toMatchObject({ error: { code: 'INVALID_REQUEST' } });

    const untrustedPageUrl = await server.inject({
      method: 'POST',
      url: '/v1/offers',
      payload: {
        ...request.body,
        presentation: {
          marketplace: 'collector_crypt',
          pageUrl: 'https://attacker.example/assets/target',
        },
      },
    });
    expect(untrustedPageUrl.statusCode).toBe(400);
    expect(untrustedPageUrl.json()).toMatchObject({ error: { code: 'INVALID_REQUEST' } });

    const unknownField = await server.inject({
      method: 'POST',
      url: '/v1/offers',
      payload: { ...request.body, economicAmount: 1 },
    });
    expect(unknownField.statusCode).toBe(400);

    const wrongSource = await server.inject({
      method: 'POST',
      url: '/v1/offers',
      payload: {
        ...request.body,
        sourceAccounts: {
          ...request.body.sourceAccounts,
          giveNfts: [{ mint: ADDRESS[7], tokenAccount: ADDRESS[4] }],
        },
      },
    });
    expect(wrongSource.statusCode).toBe(422);
    expect(wrongSource.json()).toMatchObject({ error: { code: 'SOURCE_ACCOUNT_MISMATCH' } });
  });

  it('serves inbox/assets/preferences and records only signed unverified observations', async () => {
    const targetOwner = wallet();
    const targetAsset: StoredAsset = {
      mint: ADDRESS[3],
      collectionMint: null,
      collectionVerified: false,
      standard: 'metaplex_nft',
      tokenProgram: TOKEN_PROGRAM,
      metadataJson: { name: 'Target' },
      owner: targetOwner.address,
      ownerSlot: '42',
      capability: 'classic_nft',
      allowlisted: true,
      updatedAt: NOW.toISOString(),
    };
    const server = createServer({ assets: [targetAsset] });
    const offerRequest = signedRequest();
    const created = await server.inject({
      method: 'POST',
      url: '/v1/offers',
      payload: offerRequest.body,
    });
    const offerHash = created.json<{ offerHash: string }>().offerHash;

    const inbox = await server.inject({
      method: 'GET',
      url: `/v1/inbox?address=${targetOwner.address}`,
    });
    expect(inbox.statusCode).toBe(200);
    expect(inbox.json()).toMatchObject({
      items: [{ offerHash, direction: 'inbound', status: 'open' }],
    });
    const assets = await server.inject({
      method: 'GET',
      url: `/v1/assets?owner=${targetOwner.address}&allowlisted=true`,
    });
    expect(assets.json()).toMatchObject({ items: [{ mint: ADDRESS[3], allowlisted: true }] });

    const common = {
      intentVersion: 1 as const,
      chain: 'solana' as const,
      clusterGenesisHash: config.clusterGenesisHash,
      programId: config.programId,
      ...intentTime(),
    };
    const cancelIntent = signedIntent(
      {
        ...common,
        action: 'cancel_observation',
        signer: offerRequest.maker,
        offerHash,
        txSignature: encodeBase58(new Uint8Array(64).fill(9)),
        nonce: '0d658b92-c16f-4f84-bb76-5aa760690922',
      },
      offerRequest.privateKey,
    );
    const cancellation = await server.inject({
      method: 'POST',
      url: `/v1/offers/${offerHash}/cancel-observation`,
      payload: cancelIntent,
    });
    expect(cancellation.statusCode).toBe(202);
    expect(cancellation.json()).toMatchObject({ observation: 'unverified', status: 'open' });
    expect(
      (
        await server.inject({
          method: 'POST',
          url: `/v1/offers/${offerHash}/cancel-observation`,
          payload: cancelIntent,
        })
      ).statusCode,
    ).toBe(200);

    const attemptIntent = signedIntent(
      {
        ...common,
        action: 'offer_attempt',
        signer: targetOwner.address,
        offerHash,
        txSignature: encodeBase58(new Uint8Array(64).fill(8)),
        outcome: 'submitted',
        errorCode: null,
        nonce: '29cd8eed-c640-446a-8b4f-58f7773fe3ea',
      },
      targetOwner.privateKey,
    );
    const attempt = await server.inject({
      method: 'POST',
      url: `/v1/offers/${offerHash}/attempts`,
      payload: attemptIntent,
    });
    expect(attempt.statusCode).toBe(202);
    expect(attempt.json()).toMatchObject({
      observation: 'unverified',
      state: 'client_submitted',
      status: 'open',
    });

    const preferenceIntent = signedIntent(
      {
        ...common,
        action: 'asset_preference',
        signer: targetOwner.address,
        mint: ADDRESS[3],
        acceptingOffers: false,
        nonce: 'bd5371e4-4da4-453c-b42d-28d57fb8848b',
      },
      targetOwner.privateKey,
    );
    const preference = await server.inject({
      method: 'PUT',
      url: `/v1/assets/${ADDRESS[3]}/preferences`,
      payload: preferenceIntent,
    });
    expect(preference.statusCode).toBe(201);
    expect(preference.json()).toMatchObject({
      owner: targetOwner.address,
      mint: ADDRESS[3],
      acceptingOffers: false,
    });
    const preferences = await server.inject({
      method: 'GET',
      url: `/v1/assets/preferences?address=${targetOwner.address}`,
    });
    expect(preferences.json()).toEqual({ items: [preference.json()] });

    const detail = await server.inject({ method: 'GET', url: `/v1/offers/${offerHash}` });
    expect(detail.json()).toMatchObject({ status: 'open', validity: { state: 'valid' } });
  });

  it('accepts a post-fill attempt only from the taker proven by the exact finalized settlement', async () => {
    const offerRequest = signedRequest();
    const taker = wallet();
    const outsider = wallet();
    const repository = new MemoryDeskRepository({
      now: () => NOW,
      assets: [
        {
          mint: ADDRESS[3],
          collectionMint: null,
          collectionVerified: false,
          standard: 'metaplex_nft',
          tokenProgram: TOKEN_PROGRAM,
          metadataJson: null,
          // A finalized fill has already transferred the target away from the taker.
          owner: offerRequest.maker,
          ownerSlot: '50',
          capability: 'classic_nft',
          allowlisted: true,
          updatedAt: NOW.toISOString(),
        },
      ],
    });
    const server = createServer({ repository });
    const created = await server.inject({
      method: 'POST',
      url: '/v1/offers',
      payload: offerRequest.body,
    });
    const offerHash = created.json<{ offerHash: string }>().offerHash;
    const txSignature = encodeBase58(new Uint8Array(64).fill(11));
    await repository.applyIndexedEvent({
      kind: 'offer_settled_v1',
      txSignature,
      instructionIndex: 1,
      eventIndex: 0,
      slot: '50',
      commitment: 'finalized',
      programIdVerified: true,
      offerHash,
      maker: offerRequest.maker,
      taker: taker.address,
      getMint: ADDRESS[3],
      giveMints: [ADDRESS[4]],
      usdcMint: config.usdcMint,
      usdcAmount: '18446744073709551615',
      feeBps: 0,
      filledAt: Math.floor(NOW.getTime() / 1000).toString(),
      fillReceiptVerified: true,
      observedAt: NOW.toISOString(),
    });

    const common = {
      intentVersion: 1 as const,
      chain: 'solana' as const,
      clusterGenesisHash: config.clusterGenesisHash,
      programId: config.programId,
      action: 'offer_attempt' as const,
      offerHash,
      txSignature,
      outcome: 'submitted' as const,
      errorCode: null,
      ...intentTime(),
    };
    const valid = signedIntent(
      {
        ...common,
        signer: taker.address,
        nonce: 'b87ef6ec-9458-45fd-8e4a-aa528d6e1315',
      },
      taker.privateKey,
    );
    const accepted = await server.inject({
      method: 'POST',
      url: `/v1/offers/${offerHash}/attempts`,
      payload: valid,
    });
    expect(accepted.statusCode).toBe(202);
    expect(accepted.json()).toMatchObject({
      observation: 'unverified',
      state: 'client_submitted',
      status: 'settled',
      txSignature,
    });

    const copied = signedIntent(
      {
        ...common,
        signer: outsider.address,
        nonce: 'ff0659bb-e878-47ef-bd1c-f7f7a19fc6d7',
      },
      outsider.privateKey,
    );
    const rejected = await server.inject({
      method: 'POST',
      url: `/v1/offers/${offerHash}/attempts`,
      payload: copied,
    });
    expect(rejected.statusCode).toBe(403);
    expect(rejected.json()).toMatchObject({ error: { code: 'NOT_CURRENT_TARGET_OWNER' } });
  });

  it('rejects expired, substituted, unauthorized, and replay-conflicting signed intents', async () => {
    const targetOwner = wallet();
    const server = createServer({
      assets: [
        {
          mint: ADDRESS[3],
          collectionMint: null,
          collectionVerified: false,
          standard: 'metaplex_nft',
          tokenProgram: TOKEN_PROGRAM,
          metadataJson: null,
          owner: targetOwner.address,
          ownerSlot: '42',
          capability: 'classic_nft',
          allowlisted: true,
          updatedAt: NOW.toISOString(),
        },
      ],
    });
    const request = signedRequest();
    const created = await server.inject({
      method: 'POST',
      url: '/v1/offers',
      payload: request.body,
    });
    const offerHash = created.json<{ offerHash: string }>().offerHash;
    const common = {
      intentVersion: 1 as const,
      chain: 'solana' as const,
      clusterGenesisHash: config.clusterGenesisHash,
      programId: config.programId,
    };
    const base = {
      ...common,
      action: 'cancel_observation' as const,
      signer: request.maker,
      offerHash,
      txSignature: encodeBase58(new Uint8Array(64).fill(7)),
      nonce: 'ac984340-b0c1-41dd-b910-52f155d651e1',
      ...intentTime(),
    };
    const valid = signedIntent(base, request.privateKey);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: `/v1/offers/${'b'.repeat(64)}/cancel-observation`,
          payload: valid,
        })
      ).json(),
    ).toMatchObject({ error: { code: 'INTENT_RESOURCE_MISMATCH' } });

    const tampered = { ...valid, txSignature: encodeBase58(new Uint8Array(64).fill(6)) };
    expect(
      (
        await server.inject({
          method: 'POST',
          url: `/v1/offers/${offerHash}/cancel-observation`,
          payload: tampered,
        })
      ).json(),
    ).toMatchObject({ error: { code: 'INVALID_INTENT_SIGNATURE' } });

    const oldIssued = (BigInt(Math.floor(NOW.getTime() / 1000)) - 600n).toString();
    const expired = signedIntent(
      {
        ...base,
        issuedAtUnix: oldIssued,
        expiresAtUnix: (BigInt(oldIssued) + 300n).toString(),
        nonce: 'cdac3e45-ea27-4b5b-9dc5-f895ad744aee',
      },
      request.privateKey,
    );
    expect(
      (
        await server.inject({
          method: 'POST',
          url: `/v1/offers/${offerHash}/cancel-observation`,
          payload: expired,
        })
      ).json(),
    ).toMatchObject({ error: { code: 'INTENT_EXPIRED' } });

    expect(
      (
        await server.inject({
          method: 'POST',
          url: `/v1/offers/${offerHash}/cancel-observation`,
          payload: valid,
        })
      ).statusCode,
    ).toBe(202);
    const conflicting = signedIntent(
      { ...base, txSignature: encodeBase58(new Uint8Array(64).fill(5)) },
      request.privateKey,
    );
    expect(
      (
        await server.inject({
          method: 'POST',
          url: `/v1/offers/${offerHash}/cancel-observation`,
          payload: conflicting,
        })
      ).json(),
    ).toMatchObject({ error: { code: 'INTENT_NONCE_REUSED' } });

    const outsider = wallet();
    const outsiderAttempt = signedIntent(
      {
        ...common,
        action: 'offer_attempt',
        signer: outsider.address,
        offerHash,
        txSignature: encodeBase58(new Uint8Array(64).fill(4)),
        outcome: 'submitted',
        errorCode: null,
        nonce: '11cd378d-6a61-4349-a0ac-8931b36f6042',
        ...intentTime(),
      },
      outsider.privateKey,
    );
    expect(
      (
        await server.inject({
          method: 'POST',
          url: `/v1/offers/${offerHash}/attempts`,
          payload: outsiderAttempt,
        })
      ).json(),
    ).toMatchObject({ error: { code: 'NOT_CURRENT_TARGET_OWNER' } });
  });

  it('uses a standard fail-closed error envelope and exact CORS origins', async () => {
    const unavailable: OfferChainValidator = {
      async checkHealth() {
        return false;
      },
      async validateForCreation() {
        throw new Error('not called');
      },
    };
    const server = createServer({ validator: unavailable });
    const ready = await server.inject({ method: 'GET', url: '/ready' });
    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toMatchObject({
      error: { code: 'SERVICE_NOT_READY', retryable: true, details: { rpc: 'unavailable' } },
    });

    const denied = await server.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: 'https://attacker.example' },
    });
    expect(denied.statusCode).toBe(403);
    const allowed = await server.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: 'chrome-extension://unit-test' },
    });
    expect(allowed.headers['access-control-allow-origin']).toBe('chrome-extension://unit-test');
    expect(allowed.headers['access-control-allow-methods']).toContain('PUT');
  });

  it('filters GET /v1/assets strictly to verified collection contracts when collections param is provided', async () => {
    const owner = wallet().address;
    const collectionA = ADDRESS[1];
    const collectionB = ADDRESS[2];
    const server = createServer({
      assets: [
        {
          mint: ADDRESS[3],
          collectionMint: collectionA,
          collectionVerified: true,
          standard: 'metaplex_nft',
          tokenProgram: TOKEN_PROGRAM,
          metadataJson: null,
          owner,
          ownerSlot: '10',
          capability: 'classic_spl',
          allowlisted: true,
          updatedAt: NOW.toISOString(),
        },
        {
          mint: ADDRESS[4],
          collectionMint: collectionB,
          collectionVerified: true,
          standard: 'metaplex_nft',
          tokenProgram: TOKEN_PROGRAM,
          metadataJson: null,
          owner,
          ownerSlot: '11',
          capability: 'classic_spl',
          allowlisted: true,
          updatedAt: NOW.toISOString(),
        },
        {
          mint: ADDRESS[5],
          collectionMint: collectionA,
          collectionVerified: false,
          standard: 'metaplex_nft',
          tokenProgram: TOKEN_PROGRAM,
          metadataJson: null,
          owner,
          ownerSlot: '12',
          capability: 'classic_spl',
          allowlisted: true,
          updatedAt: NOW.toISOString(),
        },
      ],
    });

    const filtered = await server.inject({
      method: 'GET',
      url: `/v1/assets?owner=${owner}&allowlisted=true&collections=${collectionA}`,
    });
    expect(filtered.statusCode).toBe(200);
    expect(
      (filtered.json() as { items: { mint: string }[] }).items.map((item) => item.mint),
    ).toEqual([ADDRESS[3]]);
  });
});
