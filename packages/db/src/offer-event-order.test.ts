import { createHash, randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { describe, expect, it } from 'vitest';

import { MemoryDeskRepository } from './memory-repository.js';
import type { IndexedChainEvent, NewStoredOffer } from './models.js';
import { PostgresDeskRepository } from './postgres-repository.js';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const postgresEnabled =
  process.env.DESK_RUN_POSTGRES_TESTS === '1' && testDatabaseUrl !== undefined;

function fixture() {
  const unique = randomUUID();
  const offer: NewStoredOffer = {
    offerHash: createHash('sha256').update(unique).digest('hex'),
    version: 1,
    chain: 'solana',
    cluster: 'localnet',
    clusterGenesisHash: 'genesis',
    programId: 'program',
    maker: `maker-${unique}`,
    taker: null,
    getMint: 'target',
    getTokenProgram: 'token',
    canonicalBytes: new Uint8Array(200).fill(1),
    makerSignature: new Uint8Array(64),
    expiryUnix: '2000000000',
    nonce: '4',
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
    usdc: null,
  };
  const idempotency = {
    scope: `offers:${offer.maker}`,
    key: unique,
    requestHash: createHash('sha256').update(`request:${unique}`).digest('hex'),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const base = {
    txSignature: unique,
    instructionIndex: 0,
    eventIndex: 0,
    slot: '50',
    commitment: 'finalized' as const,
    programIdVerified: true,
    observedAt: new Date().toISOString(),
    maker: offer.maker,
  };
  const events = {
    settlement: {
      ...base,
      kind: 'offer_settled_v1',
      offerHash: offer.offerHash,
      taker: 'taker',
      getMint: offer.getMint,
      giveMints: [],
      usdcMint: 'usdc',
      usdcAmount: '0',
      feeBps: 0,
      filledAt: '2000000000',
      fillReceiptVerified: true,
    },
    cancellation: {
      ...base,
      kind: 'offer_cancelled_v1',
      offerHash: offer.offerHash,
      cancelledAt: '2000000000',
      cancelReceiptVerified: true,
    },
    nonce: {
      ...base,
      kind: 'maker_min_nonce_advanced_v1',
      previousMinNonce: '0',
      minNonce: '5',
      makerStateVerified: true,
    },
  } satisfies Record<string, IndexedChainEvent>;
  return { offer, idempotency, events };
}

describe.skipIf(!postgresEnabled)('postgres projection serialization', () => {
  it.each(['settlement', 'cancellation', 'nonce'] as const)(
    'keeps %s evidence from committing across a paused offer insertion',
    async (kind) => {
      const repo = new PostgresDeskRepository(testDatabaseUrl!);
      const sql = postgres(testDatabaseUrl!, { max: 2 });
      const { offer, idempotency, events } = fixture();
      let release!: () => void;
      let locked!: () => void;
      const releasePromise = new Promise<void>((resolve) => {
        release = resolve;
      });
      const lockedPromise = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const holding = sql.begin(async (transaction) => {
        await transaction`select pg_advisory_xact_lock(hashtextextended(${offer.offerHash}, 1))`;
        locked();
        await releasePromise;
      });
      const writes: Promise<unknown>[] = [];
      const waitingFor = async (key: string, seed: number) => {
        const rows = await sql<{ waiting: boolean }[]>`
          select exists (
            select 1 from pg_locks where locktype = 'advisory' and not granted and objsubid = 1
              and classid::bigint = ((hashtextextended(${key}, ${seed}) >> 32) & 4294967295)
              and objid::bigint = (hashtextextended(${key}, ${seed}) & 4294967295)
          ) as waiting
        `;
        return rows[0]!.waiting;
      };
      try {
        await lockedPromise;
        writes.push(repo.createOffer(offer, idempotency));
        // Pause createOffer after taking the maker lock but before its first read
        // or INSERT. The chain writer must wait, not project into a missing row.
        await expect.poll(() => waitingFor(offer.offerHash, 1)).toBe(true);
        writes.push(repo.applyIndexedEvent(events[kind]));
        await expect.poll(() => waitingFor(offer.maker, 7)).toBe(true);
        release();
        await Promise.all([holding, ...writes]);
        expect(await repo.getOffer(offer.offerHash)).toMatchObject({
          status: kind === 'settlement' ? 'settled' : 'cancelled',
          statusCommitment: 'finalized',
        });
      } finally {
        release();
        await Promise.allSettled([holding, ...writes]);
        await repo.close();
        await sql.end();
      }
    },
  );
});

for (const backend of ['memory', 'postgres'] as const) {
  describe.skipIf(backend === 'postgres' && !postgresEnabled)(
    `${backend} event/offer order`,
    () => {
      function repository() {
        return backend === 'memory'
          ? new MemoryDeskRepository()
          : new PostgresDeskRepository(testDatabaseUrl!);
      }

      for (const kind of ['settlement', 'cancellation', 'nonce'] as const) {
        it.each(['event-first', 'offer-first', 'concurrent'] as const)(
          `projects verified ${kind} evidence with %s writes and preserves replay`,
          async (order) => {
            const repo = repository();
            const { offer, idempotency, events } = fixture();
            const event = events[kind];
            const status = kind === 'settlement' ? 'settled' : 'cancelled';
            try {
              if (order === 'event-first') {
                await repo.applyIndexedEvent(event);
                expect(await repo.createOffer(offer, idempotency)).toMatchObject({
                  offer: { status },
                });
              } else if (order === 'offer-first') {
                await repo.createOffer(offer, idempotency);
                await repo.applyIndexedEvent(event);
              } else {
                await Promise.all([
                  repo.createOffer(offer, idempotency),
                  repo.applyIndexedEvent(event),
                ]);
              }
              expect(await repo.getOffer(offer.offerHash)).toMatchObject({
                status,
                statusCommitment: 'finalized',
                statusSlot: '50',
                settlementTxSignature: kind === 'settlement' ? event.txSignature : null,
              });
              expect(await repo.applyIndexedEvent(event)).toBe('ignored');
              expect(await repo.createOffer(offer, idempotency)).toMatchObject({
                replayed: true,
                offer: { status },
              });
            } finally {
              if (repo instanceof PostgresDeskRepository) await repo.close();
            }
          },
        );
      }

      it('replays confirmed fills, but does not resurrect them on an idempotent retry after rollback', async () => {
        const repo = repository();
        const { offer, idempotency, events } = fixture();
        try {
          await repo.applyIndexedEvent({ ...events.settlement, commitment: 'confirmed' });
          expect(await repo.createOffer(offer, idempotency)).toMatchObject({
            offer: { status: 'accepted', settlementTxSignature: events.settlement.txSignature },
          });
          await repo.revertDroppedFill({
            offerHash: offer.offerHash,
            txSignature: events.settlement.txSignature,
            finalizedSlot: '51',
          });
          expect(await repo.createOffer(offer, idempotency)).toMatchObject({
            replayed: true,
            offer: { status: 'open', settlementTxSignature: null },
          });
        } finally {
          if (repo instanceof PostgresDeskRepository) await repo.close();
        }
      });

      it('requires the same verified evidence and matching cancellation maker during insert replay', async () => {
        const repo = repository();
        const { offer, idempotency, events } = fixture();
        try {
          for (const event of [
            { ...events.settlement, fillReceiptVerified: false },
            { ...events.cancellation, cancelReceiptVerified: false, txSignature: randomUUID() },
            { ...events.nonce, makerStateVerified: false, txSignature: randomUUID() },
            { ...events.cancellation, maker: 'other-maker', txSignature: randomUUID() },
            { ...events.settlement, programIdVerified: false, txSignature: randomUUID() },
            { ...events.nonce, commitment: 'confirmed' as const, txSignature: randomUUID() },
          ]) {
            await repo.applyIndexedEvent(event);
          }
          expect(await repo.createOffer(offer, idempotency)).toMatchObject({
            offer: { status: 'open' },
          });
          // Strengthening the already-deduplicated finalized receipt still projects.
          expect(await repo.applyIndexedEvent(events.settlement)).toBe('upgraded');
          expect(await repo.getOffer(offer.offerHash)).toMatchObject({ status: 'settled' });
        } finally {
          if (repo instanceof PostgresDeskRepository) await repo.close();
        }
      });

      it('retains the highest maker nonce and does not cancel its equal boundary or another maker', async () => {
        const repo = repository();
        const { offer, idempotency, events } = fixture();
        try {
          await repo.applyIndexedEvent(events.nonce);
          await repo.applyIndexedEvent({
            ...events.nonce,
            txSignature: randomUUID(),
            minNonce: '2',
            slot: '49',
          });
          expect(await repo.getMakerMinNonce(offer.maker)).toBe('5');
          expect(await repo.createOffer(offer, idempotency)).toMatchObject({
            offer: { status: 'cancelled', statusSlot: '50' },
          });
          for (const changes of [{ nonce: '5' }, { maker: 'other-maker' }]) {
            const next = fixture();
            expect(
              await repo.createOffer(
                { ...offer, offerHash: next.offer.offerHash, ...changes },
                {
                  ...next.idempotency,
                  scope: idempotency.scope,
                },
              ),
            ).toMatchObject({ offer: { status: 'open' } });
          }
        } finally {
          if (repo instanceof PostgresDeskRepository) await repo.close();
        }
      });

      it('preserves settled precedence when cancellation and nonce evidence predate publication', async () => {
        const repo = repository();
        const { offer, idempotency, events } = fixture();
        try {
          const stream = `projection:${randomUUID()}`;
          const batch = [
            events.settlement,
            { ...events.cancellation, txSignature: randomUUID(), slot: '51' },
            { ...events.nonce, txSignature: randomUUID(), slot: '52' },
          ];
          await repo.applyFinalizedBatch(
            stream,
            batch,
            { stream, lastFinalizedSlot: '52', lastSignature: batch[2]!.txSignature },
            { stream, lastFinalizedSlot: '0', lastSignature: null },
          );
          expect(await repo.createOffer(offer, idempotency)).toMatchObject({
            offer: {
              status: 'settled',
              statusSlot: '50',
              settlementTxSignature: events.settlement.txSignature,
            },
          });
        } finally {
          if (repo instanceof PostgresDeskRepository) await repo.close();
        }
      });
    },
  );
}
