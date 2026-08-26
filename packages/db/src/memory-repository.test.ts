import { describe, expect, it } from 'vitest';

import { MemoryDeskRepository } from './memory-repository.js';
import type { NewStoredOffer } from './models.js';
import { IdempotencyConflictError, OfferReplayConflictError } from './repository.js';
import { AssetOwnerConflictError, SignedIntentConflictError } from './repository.js';

const NOW = '2026-08-24T00:00:00.000Z';

function offer(hash = 'a'.repeat(64)): NewStoredOffer {
  return {
    offerHash: hash,
    version: 1,
    chain: 'solana',
    cluster: 'localnet',
    clusterGenesisHash: 'genesis',
    programId: 'program',
    maker: 'maker',
    taker: null,
    getMint: 'target',
    getTokenProgram: 'token',
    canonicalBytes: new Uint8Array([1]),
    makerSignature: new Uint8Array(64),
    expiryUnix: '2000000000',
    nonce: '0',
    salt: new Uint8Array(32),
    status: 'open',
    statusReason: null,
    statusSlot: null,
    statusCommitment: null,
    settlementTxSignature: null,
    note: null,
    marketplace: null,
    pageUrl: null,
    giveNfts: [],
    usdc: {
      mint: 'usdc',
      amountBaseUnits: '18446744073709551615',
      decimals: 6,
      sourceTokenAccount: 'ata',
    },
    createdAt: NOW,
    updatedAt: NOW,
  };
}

const idempotency = {
  scope: 'offers:maker',
  key: '018f47a0-9d20-7b45-a94e-f0da15f236dd',
  requestHash: 'request-a',
  expiresAt: '2026-08-25T00:00:00.000Z',
} as const;

describe('MemoryDeskRepository', () => {
  it('cannot publish an offer directly into settled state', async () => {
    const repository = new MemoryDeskRepository({ now: () => new Date(NOW) });
    await expect(
      repository.createOffer(
        { ...offer(), status: 'settled', settlementTxSignature: 'untrusted-client-value' },
        idempotency,
      ),
    ).rejects.toThrow('must enter the repository as open');
  });

  it('serializes concurrent idempotent creates and rejects key reuse', async () => {
    const repository = new MemoryDeskRepository({ now: () => new Date(NOW) });
    const results = await Promise.all([
      repository.createOffer(offer(), idempotency),
      repository.createOffer(offer(), idempotency),
    ]);
    expect(results.map((result) => result.replayed).sort()).toEqual([false, true]);

    await expect(
      repository.createOffer(offer('b'.repeat(64)), {
        ...idempotency,
        requestHash: 'request-b',
      }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);
  });

  it('atomically rejects concurrent natural replays with different creation fingerprints', async () => {
    const repository = new MemoryDeskRepository({ now: () => new Date(NOW) });
    const first = repository.createOffer(
      { ...offer(), note: 'first presentation' },
      { ...idempotency, requestHash: 'fingerprint-a' },
    );
    const second = repository.createOffer(
      {
        ...offer(),
        note: 'second presentation',
        usdc: { ...offer().usdc!, sourceTokenAccount: 'different-source' },
      },
      {
        ...idempotency,
        key: '018f47a0-9d20-7b45-a94e-f0da15f236de',
        requestHash: 'fingerprint-b',
      },
    );

    await expect(first).resolves.toMatchObject({ replayed: false });
    await expect(second).rejects.toBeInstanceOf(OfferReplayConflictError);
    await expect(repository.getOffer('a'.repeat(64))).resolves.toMatchObject({
      note: 'first presentation',
      usdc: { sourceTokenAccount: 'ata' },
    });
  });

  it('atomically binds a fresh idempotency key to an exact natural replay', async () => {
    const repository = new MemoryDeskRepository({ now: () => new Date(NOW) });
    await repository.createOffer(offer(), idempotency);
    const freshBinding = {
      ...idempotency,
      key: '018f47a0-9d20-7b45-a94e-f0da15f236de',
      offerHash: 'a'.repeat(64),
    };

    await expect(repository.bindCreateOfferReplay(freshBinding)).resolves.toMatchObject({
      replayed: true,
      offer: { offerHash: 'a'.repeat(64) },
    });
    await expect(repository.bindCreateOfferReplay(freshBinding)).resolves.toMatchObject({
      replayed: true,
    });
    await expect(
      repository.bindCreateOfferReplay({ ...freshBinding, requestHash: 'request-b' }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);
  });

  it('filters by exact mint and paginates deterministically', async () => {
    const repository = new MemoryDeskRepository({ now: () => new Date(NOW) });
    await repository.createOffer(offer('a'.repeat(64)), idempotency);
    await repository.createOffer(
      { ...offer('b'.repeat(64)), getMint: 'targeted-but-different' },
      { ...idempotency, key: '018f47a0-9d20-7b45-a94e-f0da15f236de' },
    );
    await repository.createOffer(offer('c'.repeat(64)), {
      ...idempotency,
      key: '018f47a0-9d20-7b45-a94e-f0da15f236df',
    });

    const first = await repository.listOffers({
      chain: 'solana',
      mint: 'target',
      status: 'open',
      limit: 1,
    });
    expect(first.items.map(({ offerHash }) => offerHash)).toEqual(['c'.repeat(64)]);
    expect(first.nextCursor).not.toBeNull();
    const second = await repository.listOffers({
      chain: 'solana',
      mint: 'target',
      status: 'open',
      cursor: first.nextCursor!,
      limit: 1,
    });
    expect(second.items.map(({ offerHash }) => offerHash)).toEqual(['a'.repeat(64)]);
  });

  it('requires finalized verified fill evidence before settlement and upgrades idempotently', async () => {
    const repository = new MemoryDeskRepository({ now: () => new Date(NOW) });
    await repository.createOffer(offer(), idempotency);
    const base = {
      kind: 'offer_settled_v1' as const,
      txSignature: 'tx',
      instructionIndex: 2,
      eventIndex: 0,
      slot: '42',
      programIdVerified: true,
      offerHash: 'a'.repeat(64),
      maker: 'maker',
      taker: 'taker',
      getMint: 'target',
      giveMints: [],
      usdcMint: 'usdc',
      usdcAmount: '18446744073709551615',
      feeBps: 0,
      filledAt: '2000000000',
      observedAt: NOW,
    };

    await repository.applyIndexedEvent({
      ...base,
      commitment: 'confirmed',
      fillReceiptVerified: false,
    });
    expect(await repository.getOffer(base.offerHash)).toMatchObject({
      status: 'accepted',
      settlementTxSignature: 'tx',
    });

    await repository.applyIndexedEvent({
      ...base,
      commitment: 'finalized',
      fillReceiptVerified: false,
    });
    expect((await repository.getOffer(base.offerHash))?.status).not.toBe('settled');
    await expect(
      repository.getFinalizedSettlementTaker(base.offerHash, base.txSignature),
    ).resolves.toBeNull();

    expect(
      await repository.applyIndexedEvent({
        ...base,
        commitment: 'finalized',
        fillReceiptVerified: true,
      }),
    ).toBe('upgraded');
    expect((await repository.getOffer(base.offerHash))?.status).toBe('settled');
    await expect(
      repository.getFinalizedSettlementTaker(base.offerHash, base.txSignature),
    ).resolves.toBe('taker');
    await expect(
      repository.getFinalizedSettlementTaker(base.offerHash, 'different-tx'),
    ).resolves.toBeNull();
  });

  it('reopens only the accepted offer bound to finalized dropped-fill evidence', async () => {
    const repository = new MemoryDeskRepository({ now: () => new Date(NOW) });
    await repository.createOffer(offer(), idempotency);
    await repository.applyIndexedEvent({
      kind: 'offer_settled_v1',
      txSignature: 'confirmed-fill',
      instructionIndex: 2,
      eventIndex: 0,
      slot: '42',
      commitment: 'confirmed',
      programIdVerified: true,
      offerHash: 'a'.repeat(64),
      maker: 'maker',
      taker: 'taker',
      getMint: 'target',
      giveMints: [],
      usdcMint: 'usdc',
      usdcAmount: '0',
      feeBps: 0,
      filledAt: '2000000000',
      fillReceiptVerified: false,
      observedAt: NOW,
    });

    await expect(
      repository.revertDroppedFill({
        offerHash: 'a'.repeat(64),
        txSignature: 'different-fill',
        finalizedSlot: '50',
      }),
    ).resolves.toBe(false);
    await expect(
      repository.revertDroppedFill({
        offerHash: 'a'.repeat(64),
        txSignature: 'confirmed-fill',
        finalizedSlot: '50',
      }),
    ).resolves.toBe(true);
    expect(await repository.getOffer('a'.repeat(64))).toMatchObject({
      status: 'open',
      statusReason: 'confirmed_fill_dropped',
      statusSlot: '50',
      statusCommitment: 'finalized',
      settlementTxSignature: null,
    });
  });

  it('commits a finalized batch and cursor together', async () => {
    const repository = new MemoryDeskRepository({ now: () => new Date(NOW) });
    await repository.createOffer(offer(), idempotency);
    await repository.applyFinalizedBatch(
      'desk-program',
      [
        {
          kind: 'offer_settled_v1',
          txSignature: 'tx-final',
          instructionIndex: 2,
          eventIndex: 0,
          slot: '43',
          commitment: 'finalized',
          programIdVerified: true,
          offerHash: 'a'.repeat(64),
          maker: 'maker',
          taker: 'taker',
          getMint: 'target',
          giveMints: [],
          usdcMint: 'usdc',
          usdcAmount: '18446744073709551615',
          feeBps: 0,
          filledAt: '2000000000',
          fillReceiptVerified: true,
          observedAt: NOW,
        },
      ],
      { stream: 'desk-program', lastFinalizedSlot: '43', lastSignature: 'tx-final' },
      { stream: 'desk-program', lastFinalizedSlot: '0', lastSignature: null },
    );
    expect((await repository.getOffer('a'.repeat(64)))?.status).toBe('settled');
    expect(await repository.getChainCursor('desk-program')).toEqual({
      stream: 'desk-program',
      lastFinalizedSlot: '43',
      lastSignature: 'tx-final',
    });
  });

  it('treats same-slot signatures as opaque cursor tokens and rejects stale writers', async () => {
    const repository = new MemoryDeskRepository({ now: () => new Date(NOW) });
    const initial = { stream: 'desk-program', lastFinalizedSlot: '0', lastSignature: null };
    const first = {
      stream: 'desk-program',
      lastFinalizedSlot: '43',
      lastSignature: 'z-opaque-rpc-position',
    };
    const laterInRpcOrder = {
      stream: 'desk-program',
      lastFinalizedSlot: '43',
      lastSignature: 'a-opaque-rpc-position',
    };

    await repository.applyFinalizedBatch('desk-program', [], first, initial);
    await expect(
      repository.applyFinalizedBatch('desk-program', [], laterInRpcOrder, first),
    ).resolves.toEqual([]);
    expect(await repository.getChainCursor('desk-program')).toEqual(laterInRpcOrder);

    await expect(
      repository.applyFinalizedBatch('desk-program', [], first, initial),
    ).rejects.toThrow('cursor changed');
  });

  it('never applies a cancellation event whose maker does not match the stored offer', async () => {
    const repository = new MemoryDeskRepository({ now: () => new Date(NOW) });
    await repository.createOffer(offer(), idempotency);
    const cancellation = {
      kind: 'offer_cancelled_v1' as const,
      txSignature: 'forged-cancel',
      instructionIndex: 0,
      eventIndex: 0,
      slot: '50',
      commitment: 'finalized' as const,
      programIdVerified: true,
      offerHash: 'a'.repeat(64),
      maker: 'attacker',
      cancelledAt: '2000000000',
      cancelReceiptVerified: true,
      observedAt: NOW,
    };
    await repository.applyIndexedEvent(cancellation);
    expect((await repository.getOffer(cancellation.offerHash))?.status).toBe('open');

    await repository.applyIndexedEvent({
      ...cancellation,
      txSignature: 'real-cancel',
      maker: 'maker',
    });
    expect((await repository.getOffer(cancellation.offerHash))?.status).toBe('cancelled');
  });

  it('stores signed observations idempotently without projecting client chain truth', async () => {
    const repository = new MemoryDeskRepository({ now: () => new Date(NOW) });
    await repository.createOffer(offer(), idempotency);
    const replay = {
      action: 'cancel_observation' as const,
      signer: 'maker',
      nonce: 'nonce-a',
      requestHash: 'hash-a',
      expiresAt: '2026-08-24T00:05:00.000Z',
    };
    const observation = {
      offerHash: 'a'.repeat(64),
      maker: 'maker',
      txSignature: 'cancel-tx',
      signature: 'wallet-signature',
      intentNonce: replay.nonce,
      issuedAtUnix: '1787529600',
      expiresAtUnix: '1787529900',
    };
    const first = await repository.recordCancelObservation(observation, replay);
    const second = await repository.recordCancelObservation(observation, replay);
    expect(first.replayed).toBe(false);
    expect(second).toEqual({ value: first.value, replayed: true });
    expect((await repository.getOffer(observation.offerHash))?.status).toBe('open');
    await expect(
      repository.recordCancelObservation(
        { ...observation, txSignature: 'different-tx' },
        { ...replay, requestHash: 'hash-b' },
      ),
    ).rejects.toBeInstanceOf(SignedIntentConflictError);
  });

  it('lists owned assets and enforces indexed ownership for signed preferences and attempts', async () => {
    const asset = {
      mint: 'target',
      collectionMint: null,
      collectionVerified: false,
      standard: 'metaplex_nft',
      tokenProgram: 'token',
      metadataJson: { name: 'Target' },
      owner: 'taker',
      ownerSlot: '42',
      capability: 'classic_nft',
      allowlisted: true,
      updatedAt: NOW,
    } as const;
    const repository = new MemoryDeskRepository({ now: () => new Date(NOW), assets: [asset] });
    await repository.createOffer(offer(), idempotency);
    const assetPage = await repository.listAssets({ owner: 'taker', allowlisted: true, limit: 20 });
    expect(assetPage.items).toEqual([asset]);
    expect((await repository.listInbox({ address: 'taker', limit: 20 })).items).toHaveLength(1);

    const preferenceReplay = {
      action: 'asset_preference' as const,
      signer: 'taker',
      nonce: 'preference-nonce',
      requestHash: 'preference-hash',
      expiresAt: '2026-08-24T00:05:00.000Z',
    };
    await expect(
      repository.upsertAssetPreference(
        {
          owner: 'attacker',
          mint: 'target',
          acceptingOffers: true,
          signature: 'sig',
          intentNonce: 'wrong-owner',
          issuedAtUnix: '1',
          expiresAtUnix: '2',
        },
        { ...preferenceReplay, signer: 'attacker', nonce: 'wrong-owner' },
      ),
    ).rejects.toBeInstanceOf(AssetOwnerConflictError);
    await repository.upsertAssetPreference(
      {
        owner: 'taker',
        mint: 'target',
        acceptingOffers: true,
        signature: 'sig',
        intentNonce: preferenceReplay.nonce,
        issuedAtUnix: '1',
        expiresAtUnix: '2',
      },
      preferenceReplay,
    );
    expect(await repository.listAssetPreferences('taker')).toMatchObject([
      { mint: 'target', acceptingOffers: true },
    ]);

    await repository.recordOfferAttempt(
      {
        id: 'attempt-id',
        offerHash: 'a'.repeat(64),
        observer: 'taker',
        txSignature: 'attempt-tx',
        state: 'client_submitted',
        errorCode: null,
        signature: 'sig',
        intentNonce: 'attempt-nonce',
        issuedAtUnix: '1',
        expiresAtUnix: '2',
      },
      {
        action: 'offer_attempt',
        signer: 'taker',
        nonce: 'attempt-nonce',
        requestHash: 'attempt-hash',
        expiresAt: '2026-08-24T00:05:00.000Z',
      },
    );
    expect((await repository.getOffer('a'.repeat(64)))?.status).toBe('open');
  });
});
