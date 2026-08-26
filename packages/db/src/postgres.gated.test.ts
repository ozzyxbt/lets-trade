import { createHash, randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { describe, expect, it } from 'vitest';

import { PostgresDeskRepository } from './postgres-repository.js';
import type { NewStoredOffer } from './models.js';
import { IdempotencyConflictError, OfferReplayConflictError } from './repository.js';

const enabled = process.env.DESK_RUN_POSTGRES_TESTS === '1';
const testDatabaseUrl = process.env.TEST_DATABASE_URL;

function replayOffer(unique: string, offerHash: string): NewStoredOffer {
  const now = new Date().toISOString();
  return {
    offerHash,
    version: 1,
    chain: 'solana',
    cluster: 'localnet',
    clusterGenesisHash: `genesis-${unique}`,
    programId: `program-${unique}`,
    maker: `maker-${unique}`,
    taker: null,
    getMint: `target-${unique}`,
    getTokenProgram: 'token-program',
    canonicalBytes: new Uint8Array(200).fill(1),
    makerSignature: new Uint8Array(64).fill(2),
    expiryUnix: '2000000000',
    nonce: '0',
    salt: new Uint8Array(32).fill(3),
    status: 'open',
    statusReason: null,
    statusSlot: '42',
    statusCommitment: 'finalized',
    settlementTxSignature: null,
    note: null,
    marketplace: null,
    pageUrl: null,
    giveNfts: [],
    usdc: {
      mint: `usdc-${unique}`,
      amountBaseUnits: '1',
      decimals: 6,
      sourceTokenAccount: `source-${unique}`,
    },
    createdAt: now,
    updatedAt: now,
  };
}

describe.runIf(enabled && testDatabaseUrl !== undefined)('PostgresDeskRepository (gated)', () => {
  it('connects to an explicitly supplied test database', async () => {
    const repository = new PostgresDeskRepository(testDatabaseUrl!);
    try {
      expect(await repository.checkHealth()).toBe(true);
    } finally {
      await repository.close();
    }
  });

  it('atomically advances opaque same-slot cursor tokens and rejects a stale writer', async () => {
    const repository = new PostgresDeskRepository(testDatabaseUrl!);
    const stream = `test:indexer:${randomUUID()}`;
    const initial = { stream, lastFinalizedSlot: '0', lastSignature: null };
    const first = { stream, lastFinalizedSlot: '43', lastSignature: 'z-opaque-rpc-position' };
    const laterInRpcOrder = {
      stream,
      lastFinalizedSlot: '43',
      lastSignature: 'a-opaque-rpc-position',
    };
    try {
      await repository.applyFinalizedBatch(stream, [], first, initial);
      await expect(
        repository.applyFinalizedBatch(stream, [], laterInRpcOrder, first),
      ).resolves.toEqual([]);
      expect(await repository.getChainCursor(stream)).toEqual(laterInRpcOrder);
      await expect(repository.applyFinalizedBatch(stream, [], first, initial)).rejects.toThrow(
        'cursor changed',
      );
    } finally {
      await repository.close();
    }
  });

  it('atomically rejects concurrent offer-hash replays with different fingerprints', async () => {
    const repository = new PostgresDeskRepository(testDatabaseUrl!);
    const unique = randomUUID();
    const offerHash = createHash('sha256').update(`offer:${unique}`).digest('hex');
    const fingerprintA = createHash('sha256').update(`fingerprint-a:${unique}`).digest('hex');
    const fingerprintB = createHash('sha256').update(`fingerprint-b:${unique}`).digest('hex');
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const base = replayOffer(unique, offerHash);
    try {
      const results = await Promise.allSettled([
        repository.createOffer(
          { ...base, note: 'presentation-a' },
          {
            scope: `offers:${base.maker}`,
            key: randomUUID(),
            requestHash: fingerprintA,
            expiresAt,
          },
        ),
        repository.createOffer(
          {
            ...base,
            note: 'presentation-b',
            usdc: { ...base.usdc!, sourceTokenAccount: `other-source-${unique}` },
          },
          {
            scope: `offers:${base.maker}`,
            key: randomUUID(),
            requestHash: fingerprintB,
            expiresAt,
          },
        ),
      ]);

      expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
      const rejection = results.find(({ status }) => status === 'rejected');
      expect(rejection).toMatchObject({ status: 'rejected' });
      if (rejection?.status !== 'rejected') throw new Error('expected one rejected replay');
      expect(rejection.reason).toBeInstanceOf(OfferReplayConflictError);

      const stored = await repository.getOffer(offerHash);
      const firstWon = results[0]?.status === 'fulfilled';
      expect(stored).toMatchObject(
        firstWon
          ? { note: 'presentation-a', usdc: { sourceTokenAccount: `source-${unique}` } }
          : {
              note: 'presentation-b',
              usdc: { sourceTokenAccount: `other-source-${unique}` },
            },
      );
    } finally {
      await repository.close();
    }
  });

  it('persists a fresh idempotency binding for an exact natural replay', async () => {
    const repository = new PostgresDeskRepository(testDatabaseUrl!);
    const unique = randomUUID();
    const offerHash = createHash('sha256').update(`offer:${unique}`).digest('hex');
    const requestHash = createHash('sha256').update(`fingerprint:${unique}`).digest('hex');
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const storedOffer = replayOffer(unique, offerHash);
    const scope = `offers:${storedOffer.maker}`;
    try {
      await repository.createOffer(storedOffer, {
        scope,
        key: randomUUID(),
        requestHash,
        expiresAt,
      });
      const freshBinding = {
        scope,
        key: randomUUID(),
        requestHash,
        offerHash,
        expiresAt,
      };

      await expect(repository.bindCreateOfferReplay(freshBinding)).resolves.toMatchObject({
        replayed: true,
        offer: { offerHash },
      });
      await expect(repository.bindCreateOfferReplay(freshBinding)).resolves.toMatchObject({
        replayed: true,
      });
      await expect(
        repository.bindCreateOfferReplay({
          ...freshBinding,
          requestHash: createHash('sha256').update(`different:${unique}`).digest('hex'),
        }),
      ).rejects.toBeInstanceOf(IdempotencyConflictError);
    } finally {
      await repository.close();
    }
  });

  it('persists signed lifecycle observations without accepting client chain truth', async () => {
    const repository = new PostgresDeskRepository(testDatabaseUrl!);
    const sql = postgres(testDatabaseUrl!, { max: 1 });
    const unique = randomUUID();
    const offerHash = createHash('sha256').update(unique).digest('hex');
    const maker = `maker-${unique}`;
    const owner = `owner-${unique}`;
    const mint = `mint-${unique}`;
    const now = new Date().toISOString();
    const storedOffer: NewStoredOffer = {
      offerHash,
      version: 1,
      chain: 'solana',
      cluster: 'localnet',
      clusterGenesisHash: 'genesis',
      programId: 'program',
      maker,
      taker: null,
      getMint: mint,
      getTokenProgram: 'token-program',
      canonicalBytes: new Uint8Array(200).fill(1),
      makerSignature: new Uint8Array(64).fill(2),
      expiryUnix: '2000000000',
      nonce: '0',
      salt: new Uint8Array(32).fill(3),
      status: 'open',
      statusReason: null,
      statusSlot: '42',
      statusCommitment: 'finalized',
      settlementTxSignature: null,
      note: null,
      marketplace: null,
      pageUrl: null,
      lookupTable: {
        address: `lookup-${unique}`,
        addresses: [`program-${unique}`, `source-${unique}`],
      },
      giveNfts: [],
      usdc: {
        mint: `usdc-${unique}`,
        amountBaseUnits: '1',
        decimals: 6,
        sourceTokenAccount: `source-${unique}`,
      },
      createdAt: now,
      updatedAt: now,
    };
    try {
      await sql`
        insert into assets (
          mint, collection_mint, collection_verified, standard, token_program,
          metadata_json, owner, owner_slot, capability, updated_at
        ) values (
          ${mint}, null, false, 'metaplex_nft', 'token-program',
          ${sql.json({ name: 'Target' })}, ${owner}, 42, 'classic_nft', now()
        )
      `;
      await sql`
        insert into allowlist_assets (
          key, kind, capabilities, active, provenance_json, onchain_slot, updated_at
        ) values (${mint}, 'mint', 1, true, ${sql.json({ source: 'test' })}, 42, now())
      `;
      const legacyMint = `legacy-${unique}`;
      await sql`
        insert into asset_preferences (owner, mint, accepting_offers, signature, updated_at)
        values (${owner}, ${legacyMint}, true, 'legacy-unauthenticated-signature', now())
      `;
      await expect(repository.listAssetPreferences(owner)).resolves.toEqual([]);
      const idempotency = {
        scope: `offers:${maker}`,
        key: unique,
        requestHash: createHash('sha256').update(`request:${unique}`).digest('hex'),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        validationCheckedAt: now,
      };
      await repository.createOffer(storedOffer, idempotency);
      await expect(
        repository.bindCreateOfferReplay({
          scope: idempotency.scope,
          key: idempotency.key,
          requestHash: idempotency.requestHash,
          offerHash,
          expiresAt: idempotency.expiresAt,
        }),
      ).resolves.toMatchObject({ replayed: true, validationCheckedAt: now });

      const cancelReplay = {
        action: 'cancel_observation' as const,
        signer: maker,
        nonce: `cancel-${unique}`,
        requestHash: createHash('sha256').update(`cancel:${unique}`).digest('hex'),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      };
      const cancel = {
        offerHash,
        maker,
        txSignature: `cancel-tx-${unique}`,
        signature: `cancel-signature-${unique}`,
        intentNonce: cancelReplay.nonce,
        issuedAtUnix: '1787529600',
        expiresAtUnix: '1787529900',
      };
      const firstCancel = await repository.recordCancelObservation(cancel, cancelReplay);
      const replayedCancel = await repository.recordCancelObservation(cancel, cancelReplay);
      expect(firstCancel.replayed).toBe(false);
      expect(replayedCancel.replayed).toBe(true);

      await repository.recordOfferAttempt(
        {
          id: createHash('sha256').update(`attempt:${unique}`).digest('hex'),
          offerHash,
          observer: owner,
          txSignature: `attempt-tx-${unique}`,
          state: 'client_submitted',
          errorCode: null,
          signature: `attempt-signature-${unique}`,
          intentNonce: `attempt-${unique}`,
          issuedAtUnix: '1787529600',
          expiresAtUnix: '1787529900',
        },
        {
          action: 'offer_attempt',
          signer: owner,
          nonce: `attempt-${unique}`,
          requestHash: createHash('sha256').update(`attempt-request:${unique}`).digest('hex'),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      );
      const legacyAttemptSignature = `legacy-attempt-${unique}`;
      await sql`
        insert into offer_attempts (id, offer_hash, tx_signature, state, created_at)
        values (${`legacy-${unique}`}, ${offerHash}, ${legacyAttemptSignature}, 'submitted', now())
      `;
      await expect(
        repository.recordOfferAttempt(
          {
            id: `replacement-${unique}`,
            offerHash,
            observer: owner,
            txSignature: legacyAttemptSignature,
            state: 'client_submitted',
            errorCode: null,
            signature: `attempt-signature-${unique}`,
            intentNonce: `legacy-attempt-${unique}`,
            issuedAtUnix: '1787529600',
            expiresAtUnix: '1787529900',
          },
          {
            action: 'offer_attempt',
            signer: owner,
            nonce: `legacy-attempt-${unique}`,
            requestHash: createHash('sha256')
              .update(`legacy-attempt-request:${unique}`)
              .digest('hex'),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        ),
      ).rejects.toThrow('already bound');
      await repository.upsertAssetPreference(
        {
          owner,
          mint,
          acceptingOffers: true,
          signature: `preference-signature-${unique}`,
          intentNonce: `preference-${unique}`,
          issuedAtUnix: '1787529600',
          expiresAtUnix: '1787529900',
        },
        {
          action: 'asset_preference',
          signer: owner,
          nonce: `preference-${unique}`,
          requestHash: createHash('sha256').update(`preference:${unique}`).digest('hex'),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      );
      expect(await repository.listAssets({ owner, allowlisted: true, limit: 20 })).toMatchObject({
        items: [{ mint, owner, allowlisted: true }],
      });
      expect((await repository.listInbox({ address: owner, limit: 20 })).items).toHaveLength(1);
      expect(await repository.listAssetPreferences(owner)).toMatchObject([
        { mint, owner, acceptingOffers: true },
      ]);
      expect(await repository.getOffer(offerHash)).toMatchObject({
        status: 'open',
        lookupTable: {
          address: `lookup-${unique}`,
          addresses: [`program-${unique}`, `source-${unique}`],
        },
      });

      const settledOfferHash = createHash('sha256').update(`settled:${unique}`).digest('hex');
      const settlementSignature = `settlement-${unique}`;
      const settlementTaker = `settlement-taker-${unique}`;
      await repository.createOffer(
        { ...storedOffer, offerHash: settledOfferHash },
        {
          ...idempotency,
          key: `settled-${unique}`,
          requestHash: createHash('sha256').update(`settled-request:${unique}`).digest('hex'),
        },
      );
      await repository.applyIndexedEvent({
        kind: 'offer_settled_v1',
        txSignature: settlementSignature,
        instructionIndex: 1,
        eventIndex: 0,
        slot: '49',
        commitment: 'finalized',
        programIdVerified: true,
        offerHash: settledOfferHash,
        maker,
        taker: settlementTaker,
        getMint: mint,
        giveMints: [],
        usdcMint: `usdc-${unique}`,
        usdcAmount: '1',
        feeBps: 0,
        filledAt: '2000000000',
        fillReceiptVerified: true,
        observedAt: now,
      });
      await expect(
        repository.getFinalizedSettlementTaker(settledOfferHash, settlementSignature),
      ).resolves.toBe(settlementTaker);
      await expect(
        repository.getFinalizedSettlementTaker(settledOfferHash, `wrong-${unique}`),
      ).resolves.toBeNull();

      await repository.applyIndexedEvent({
        kind: 'offer_cancelled_v1',
        txSignature: `forged-event-${unique}`,
        instructionIndex: 0,
        eventIndex: 0,
        slot: '50',
        commitment: 'finalized',
        programIdVerified: true,
        offerHash,
        maker: `attacker-${unique}`,
        cancelledAt: '2000000000',
        cancelReceiptVerified: true,
        observedAt: now,
      });
      expect((await repository.getOffer(offerHash))?.status).toBe('open');
      await repository.applyIndexedEvent({
        kind: 'offer_cancelled_v1',
        txSignature: `real-event-${unique}`,
        instructionIndex: 0,
        eventIndex: 0,
        slot: '51',
        commitment: 'finalized',
        programIdVerified: true,
        offerHash,
        maker,
        cancelledAt: '2000000001',
        cancelReceiptVerified: true,
        observedAt: now,
      });
      expect((await repository.getOffer(offerHash))?.status).toBe('cancelled');
    } finally {
      await Promise.all([repository.close(), sql.end({ timeout: 5 })]);
    }
  });
});
