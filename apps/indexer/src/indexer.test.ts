import { MemoryDeskRepository, type NewStoredOffer } from '@desk/db';
import { encodeBase58 } from '@desk/domain';
import { describe, expect, it } from 'vitest';

import {
  normalizeProgramEvent,
  ProgramEventDecodeError,
  type RawProgramEvent,
} from './decoders.js';
import { reconcileOfferValidity } from './reconcile.js';
import { IndexerWorker, runIndexerLoop, type IndexerChainSource } from './worker.js';

const ADDRESS = [
  '11111111111111111111111111111111',
  '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi',
  '8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR',
  'CktRuQ2mttgRGkXJtyksdKHjUdc2C4TgDzyB98oEzy8',
] as const;
const PROGRAM_ID = ADDRESS[1];
const OFFER_HASH = 'ab'.repeat(32);
const TX_SIGNATURE = encodeBase58(new Uint8Array(64).fill(7));
const NOW = '2026-08-24T00:00:00.000Z';

function storedOffer(): NewStoredOffer {
  return {
    offerHash: OFFER_HASH,
    version: 1,
    chain: 'solana',
    cluster: 'localnet',
    clusterGenesisHash: ADDRESS[0],
    programId: PROGRAM_ID,
    maker: ADDRESS[2],
    taker: null,
    getMint: ADDRESS[3],
    getTokenProgram: ADDRESS[0],
    canonicalBytes: new Uint8Array(256),
    makerSignature: new Uint8Array(64),
    expiryUnix: '2000000100',
    nonce: '0',
    salt: new Uint8Array(32),
    status: 'open',
    statusReason: null,
    statusSlot: '1',
    statusCommitment: 'finalized',
    settlementTxSignature: null,
    note: null,
    marketplace: null,
    pageUrl: null,
    giveNfts: [],
    usdc: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function settlementEvent(
  commitment: 'confirmed' | 'finalized',
  withEvidence: boolean,
): RawProgramEvent {
  return {
    programId: PROGRAM_ID,
    txSignature: TX_SIGNATURE,
    instructionIndex: 2,
    eventIndex: 0,
    slot: '42',
    commitment,
    observedAt: NOW,
    event: {
      name: 'OfferSettledV1',
      offerHash: OFFER_HASH,
      maker: ADDRESS[2],
      taker: ADDRESS[3],
      getMint: ADDRESS[3],
      giveMints: [],
      usdcMint: ADDRESS[0],
      usdcAmount: '0',
      feeBps: 0,
      filledAt: '2000000000',
      evidence: withEvidence
        ? {
            accountType: 'fill_receipt',
            offerHash: OFFER_HASH,
            verifiedOwnerProgram: PROGRAM_ID,
            verified: true,
          }
        : null,
    },
  };
}

async function seededRepository(): Promise<MemoryDeskRepository> {
  const repository = new MemoryDeskRepository({ now: () => new Date(NOW) });
  await repository.createOffer(storedOffer(), {
    scope: 'offers:maker',
    key: '72f91f3c-1183-4c9e-8581-4b85a6d22bd0',
    requestHash: 'request',
    expiresAt: '2026-08-25T00:00:00.000Z',
  });
  return repository;
}

describe('indexer normalization and reconciliation', () => {
  it('binds events and account evidence to the configured program', () => {
    expect(normalizeProgramEvent(settlementEvent('finalized', true), PROGRAM_ID)).toMatchObject({
      kind: 'offer_settled_v1',
      programIdVerified: true,
      fillReceiptVerified: true,
      slot: '42',
    });
    expect(() => normalizeProgramEvent(settlementEvent('finalized', true), ADDRESS[0])).toThrow(
      ProgramEventDecodeError,
    );

    const mismatchedEvidence = settlementEvent('finalized', true);
    if (mismatchedEvidence.event.name !== 'OfferSettledV1') throw new Error('bad fixture');
    mismatchedEvidence.event.evidence = {
      ...mismatchedEvidence.event.evidence!,
      verifiedOwnerProgram: ADDRESS[0],
    };
    expect(normalizeProgramEvent(mismatchedEvidence, PROGRAM_ID)).toMatchObject({
      fillReceiptVerified: false,
    });
  });

  it('does not settle at confirmed commitment or without verified FillReceipt evidence', async () => {
    const repository = await seededRepository();
    await repository.applyIndexedEvent(
      normalizeProgramEvent(settlementEvent('confirmed', false), PROGRAM_ID),
    );
    expect(await repository.getOffer(OFFER_HASH)).toMatchObject({
      status: 'accepted',
      settlementTxSignature: TX_SIGNATURE,
    });

    await repository.applyIndexedEvent(
      normalizeProgramEvent(settlementEvent('finalized', false), PROGRAM_ID),
    );
    expect((await repository.getOffer(OFFER_HASH))?.status).not.toBe('settled');

    await repository.applyIndexedEvent(
      normalizeProgramEvent(settlementEvent('finalized', true), PROGRAM_ID),
    );
    expect((await repository.getOffer(OFFER_HASH))?.status).toBe('settled');
  });

  it('reopens a confirmed fill only after the same transaction is proven dropped', async () => {
    const repository = await seededRepository();
    await repository.applyIndexedEvent(
      normalizeProgramEvent(settlementEvent('confirmed', false), PROGRAM_ID),
    );

    await expect(
      reconcileOfferValidity(
        repository,
        {
          async probe() {
            return { state: 'fill_dropped', slot: '50', txSignature: TX_SIGNATURE };
          },
        },
        OFFER_HASH,
      ),
    ).resolves.toBe(true);
    expect(await repository.getOffer(OFFER_HASH)).toMatchObject({
      status: 'open',
      statusCommitment: 'finalized',
      settlementTxSignature: null,
    });
  });

  it('advances a finalized cursor atomically and replays idempotently after restart', async () => {
    const repository = await seededRepository();
    const stream = `desk-program:${PROGRAM_ID}`;
    const source: IndexerChainSource = {
      async checkHealth() {
        return true;
      },
      async fetchFinalizedEventsAfter() {
        return {
          events: [settlementEvent('finalized', true)],
          transactions: [{ signature: TX_SIGNATURE, slot: '42' }],
          nextCursor: { stream, lastFinalizedSlot: '42', lastSignature: TX_SIGNATURE },
          finalizedHeadSlot: '45',
        };
      },
    };
    const firstWorker = new IndexerWorker({ repository, source, programId: PROGRAM_ID });
    expect((await firstWorker.reconcileOnce()).results).toEqual(['applied']);
    const restartedWorker = new IndexerWorker({ repository, source, programId: PROGRAM_ID });
    expect((await restartedWorker.reconcileOnce()).results).toEqual(['ignored']);
    expect(await repository.getChainCursor(stream)).toMatchObject({ lastFinalizedSlot: '42' });
  });

  it('does not advance the cursor when a page contains an invalid/non-finalized event', async () => {
    const repository = await seededRepository();
    const stream = `desk-program:${PROGRAM_ID}`;
    const source: IndexerChainSource = {
      async checkHealth() {
        return true;
      },
      async fetchFinalizedEventsAfter() {
        return {
          events: [settlementEvent('confirmed', true)],
          transactions: [{ signature: TX_SIGNATURE, slot: '42' }],
          nextCursor: { stream, lastFinalizedSlot: '42', lastSignature: TX_SIGNATURE },
          finalizedHeadSlot: '45',
        };
      },
    };
    const worker = new IndexerWorker({ repository, source, programId: PROGRAM_ID });
    await expect(worker.reconcileOnce()).rejects.toThrow('non-finalized');
    expect(await repository.getChainCursor(stream)).toBeNull();
    expect((await repository.getOffer(OFFER_HASH))?.status).toBe('open');
  });

  it('runs an injected finalized source until an abort signal requests shutdown', async () => {
    const repository = await seededRepository();
    const stream = `desk-program:${PROGRAM_ID}`;
    const abort = new AbortController();
    let calls = 0;
    const source: IndexerChainSource = {
      async checkHealth() {
        return true;
      },
      async fetchFinalizedEventsAfter() {
        calls += 1;
        abort.abort();
        return {
          events: [],
          transactions: [],
          nextCursor: { stream, lastFinalizedSlot: '0', lastSignature: null },
          finalizedHeadSlot: '42',
        };
      },
    };

    await runIndexerLoop(new IndexerWorker({ repository, source, programId: PROGRAM_ID }), {
      signal: abort.signal,
      intervalMs: 60_000,
    });
    expect(calls).toBe(1);
    expect(await repository.getChainCursor(stream)).toMatchObject({ lastFinalizedSlot: '0' });
  });

  it('stale/expiry reconciliation cannot manufacture settlement', async () => {
    const repository = await seededRepository();
    expect(
      await reconcileOfferValidity(
        repository,
        {
          async probe() {
            return { state: 'stale', slot: '50', reason: 'delegate_revoked' };
          },
        },
        OFFER_HASH,
      ),
    ).toBe(true);
    expect((await repository.getOffer(OFFER_HASH))?.status).toBe('stale');
    expect(
      await reconcileOfferValidity(
        repository,
        {
          async probe() {
            return { state: 'expired', slot: '51', chainUnix: '2000000200' };
          },
        },
        OFFER_HASH,
      ),
    ).toBe(true);
    expect((await repository.getOffer(OFFER_HASH))?.status).toBe('expired');
  });
});
