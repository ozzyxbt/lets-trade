import type { ApplyIndexedEventResult, ChainCursor, DeskRepository } from '@desk/db';

import { normalizeProgramEvent, type RawProgramEvent } from './decoders.js';

export type FinalizedEventPage = {
  readonly events: readonly RawProgramEvent[];
  /** Transactions are oldest-to-newest in the authoritative RPC order. */
  readonly transactions: readonly TransactionPosition[];
  readonly nextCursor: ChainCursor;
  readonly finalizedHeadSlot: string;
};

export type TransactionPosition = {
  readonly signature: string;
  readonly slot: string;
};

export interface IndexerChainSource {
  checkHealth(): Promise<boolean>;
  fetchFinalizedEventsAfter(cursor: ChainCursor, limit: number): Promise<FinalizedEventPage>;
}

function assertRpcOrderedPage(page: FinalizedEventPage, previousCursor: ChainCursor): void {
  const finalizedHeadSlot = BigInt(page.finalizedHeadSlot);
  const transactionIndex = new Map<string, number>();
  let previousSlot: bigint | null = null;
  for (let index = 0; index < page.transactions.length; index += 1) {
    const position = page.transactions[index]!;
    const slot = BigInt(position.slot);
    if (previousSlot !== null && slot < previousSlot) {
      throw new Error('Chain source transactions must be oldest-to-newest');
    }
    if (transactionIndex.has(position.signature)) {
      throw new Error('Chain source returned a duplicate transaction position');
    }
    transactionIndex.set(position.signature, index);
    previousSlot = slot;
  }

  const newest = page.transactions.at(-1);
  if (newest === undefined) {
    if (
      page.nextCursor.lastFinalizedSlot !== previousCursor.lastFinalizedSlot ||
      page.nextCursor.lastSignature !== previousCursor.lastSignature
    ) {
      throw new Error('An empty page cannot advance the transaction cursor');
    }
  } else if (
    page.nextCursor.lastFinalizedSlot !== newest.slot ||
    page.nextCursor.lastSignature !== newest.signature
  ) {
    throw new Error('Next cursor must identify the newest transaction in the page');
  }
  if (newest !== undefined && BigInt(newest.slot) > finalizedHeadSlot) {
    throw new Error('Chain source transaction is ahead of its finalized head');
  }

  let previousTransactionIndex = -1;
  let previousInstructionIndex = -1;
  let previousEventIndex = -1;
  for (const event of page.events) {
    const index = transactionIndex.get(event.txSignature);
    if (index === undefined || page.transactions[index]!.slot !== event.slot) {
      throw new Error('Event does not match a transaction position in its page');
    }
    if (
      index < previousTransactionIndex ||
      (index === previousTransactionIndex && event.instructionIndex < previousInstructionIndex) ||
      (index === previousTransactionIndex &&
        event.instructionIndex === previousInstructionIndex &&
        event.eventIndex <= previousEventIndex)
    ) {
      throw new Error('Chain source events are not in transaction/log order');
    }
    if (index !== previousTransactionIndex || event.instructionIndex !== previousInstructionIndex) {
      previousEventIndex = -1;
    }
    previousTransactionIndex = index;
    previousInstructionIndex = event.instructionIndex;
    previousEventIndex = event.eventIndex;
  }
}

export type IndexerWorkerOptions = {
  readonly repository: DeskRepository;
  readonly source: IndexerChainSource;
  readonly programId: string;
  readonly stream?: string;
  readonly pageSize?: number;
};

export class IndexerWorker {
  readonly #repository: DeskRepository;
  readonly #source: IndexerChainSource;
  readonly #programId: string;
  readonly #stream: string;
  readonly #pageSize: number;

  public constructor(options: IndexerWorkerOptions) {
    this.#repository = options.repository;
    this.#source = options.source;
    this.#programId = options.programId;
    this.#stream = options.stream ?? `desk-program:${options.programId}`;
    this.#pageSize = options.pageSize ?? 100;
  }

  public async ingestSubscription(raw: RawProgramEvent): Promise<ApplyIndexedEventResult> {
    const event = normalizeProgramEvent(raw, this.#programId);
    if (event.commitment === 'finalized') {
      // Finalized events belong in the cursor-backed reconciliation path.
      throw new Error('Use reconcileOnce for finalized observations');
    }
    return this.#repository.applyIndexedEvent(event);
  }

  public async reconcileOnce(): Promise<{
    readonly results: readonly ApplyIndexedEventResult[];
    readonly cursor: ChainCursor;
    readonly finalizedHeadSlot: string;
  }> {
    const cursor =
      (await this.#repository.getChainCursor(this.#stream)) ??
      ({ stream: this.#stream, lastFinalizedSlot: '0', lastSignature: null } as const);
    const page = await this.#source.fetchFinalizedEventsAfter(cursor, this.#pageSize);
    if (page.nextCursor.stream !== this.#stream) {
      throw new Error('Chain source returned a cursor for the wrong stream');
    }
    assertRpcOrderedPage(page, cursor);

    // Decode the complete page before the transaction. A malformed event must
    // not advance the cursor and hide a gap.
    const normalized = page.events.map((raw) => normalizeProgramEvent(raw, this.#programId));
    if (normalized.some((event) => event.commitment !== 'finalized')) {
      throw new Error('Finalized backfill source returned a non-finalized event');
    }
    const results = await this.#repository.applyFinalizedBatch(
      this.#stream,
      normalized,
      page.nextCursor,
      cursor,
    );
    return { results, cursor: page.nextCursor, finalizedHeadSlot: page.finalizedHeadSlot };
  }

  public async health(): Promise<{
    readonly database: 'ready' | 'unavailable';
    readonly rpc: 'ready' | 'unavailable';
    readonly cursor: ChainCursor | null;
  }> {
    const [database, rpc, cursor] = await Promise.all([
      this.#repository.checkHealth(),
      this.#source.checkHealth(),
      this.#repository.getChainCursor(this.#stream),
    ]);
    return {
      database: database ? 'ready' : 'unavailable',
      rpc: rpc ? 'ready' : 'unavailable',
      cursor,
    };
  }
}

export type RunIndexerLoopOptions = {
  readonly signal: AbortSignal;
  readonly intervalMs?: number;
  readonly errorBackoffMs?: number;
  readonly onError?: (error: unknown) => 'retry' | 'throw';
  readonly onIteration?: (result: Awaited<ReturnType<IndexerWorker['reconcileOnce']>>) => void;
};

function waitForNextIteration(signal: AbortSignal, intervalMs: number): Promise<void> {
  if (signal.aborted || intervalMs === 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timeout = setTimeout(finish, intervalMs);
    function finish(): void {
      clearTimeout(timeout);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    signal.addEventListener('abort', finish, { once: true });
  });
}

/** Runs a supplied finalized chain source until shutdown; transport wiring stays injectable. */
export async function runIndexerLoop(
  worker: IndexerWorker,
  options: RunIndexerLoopOptions,
): Promise<void> {
  const intervalMs = options.intervalMs ?? 1_000;
  const errorBackoffMs = options.errorBackoffMs ?? intervalMs;
  if (
    !Number.isSafeInteger(intervalMs) ||
    intervalMs < 0 ||
    !Number.isSafeInteger(errorBackoffMs) ||
    errorBackoffMs < 0
  ) {
    throw new Error('Indexer intervals must be non-negative safe integers');
  }
  while (!options.signal.aborted) {
    try {
      const result = await worker.reconcileOnce();
      options.onIteration?.(result);
      await waitForNextIteration(options.signal, intervalMs);
    } catch (error) {
      if (options.signal.aborted) return;
      if (options.onError?.(error) !== 'retry') throw error;
      await waitForNextIteration(options.signal, errorBackoffMs);
    }
  }
}
