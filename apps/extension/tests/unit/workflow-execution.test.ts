import { base64ToBytes, bytesToBase64, encodeBase58, encodeCanonicalOffer } from '@desk/domain';
import {
  buildDeterministicLegacyTransaction,
  buildReviewedDeskCancelOffer,
  buildReviewedDeskCreateOffer,
  createTransactionOrchestrationState,
  digestTransactionBytes,
} from '@desk/solana-client';
import { Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import { describe, expect, it, vi } from 'vitest';

import {
  ReviewedTransactionCommandSchema,
  type ReviewedTransactionCommand,
} from '../../src/bridge/reviewed-signing';
import type { AuthenticatedDocumentBinding } from '../../src/bridge/authenticated-document';
import { TransactionWorkflowExecutor } from '../../src/transactions/workflow-execution';
import {
  TransactionWorkflowStore,
  updateTransactionWorkflowRecord,
  type TransactionWorkflowRecord,
  type TransactionWorkflowStorage,
} from '../../src/transactions/workflow-store';

const key = (byte: number) => new PublicKey(new Uint8Array(32).fill(byte));
const NOW_MS = 1_800_000_000_000;
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const DOCUMENT_A = {
  documentId: 'document-a',
  documentEpoch: 'document-a',
} as const;
const DOCUMENT_B = {
  documentId: 'document-b',
  documentEpoch: 'document-b',
} as const;

type ExecutionPhase =
  | 'prepare'
  | 'simulation'
  | 'wallet_prompt'
  | 'post_wallet'
  | 'send'
  | 'observe'
  | 'recovery_observe';

class MemoryStorage implements TransactionWorkflowStorage {
  readonly values = new Map<string, unknown>();

  async get(key: string): Promise<Record<string, unknown>> {
    return this.values.has(key) ? { [key]: structuredClone(this.values.get(key)) } : {};
  }

  async getAll(): Promise<Record<string, unknown>> {
    return Object.fromEntries(
      [...this.values.entries()].map(([keyName, value]) => [keyName, structuredClone(value)]),
    );
  }

  async set(items: Record<string, unknown>): Promise<void> {
    for (const [keyName, value] of Object.entries(items)) {
      this.values.set(keyName, structuredClone(value));
    }
  }

  async remove(key: string): Promise<void> {
    this.values.delete(key);
  }

  onlyRecord(): { key: string; value: Record<string, unknown> } {
    const entry = [...this.values.entries()][0];
    if (!entry) throw new Error('missing record');
    return { key: entry[0], value: entry[1] as Record<string, unknown> };
  }
}

async function createFixture() {
  const maker = Keypair.generate();
  const programId = key(2).toBase58();
  const clusterGenesisHash = key(1).toBase58();
  const targetMint = key(4).toBase58();
  const giveMint = key(5).toBase58();
  const source = key(20).toBase58();
  const canonicalOffer = encodeCanonicalOffer({
    version: 1,
    chain: 'solana',
    clusterGenesisHash,
    programId,
    maker: maker.publicKey.toBase58(),
    taker: null,
    get: [
      {
        type: 'nft',
        mint: targetMint,
        tokenProgram: TOKEN_PROGRAM,
        amount: '1',
      },
    ],
    give: [
      {
        type: 'nft',
        mint: giveMint,
        tokenProgram: TOKEN_PROGRAM,
        amount: '1',
      },
    ],
    expiryUnix: '2000000000',
    nonce: '7',
    salt: 'ab'.repeat(32),
  });
  const reviewed = await buildReviewedDeskCreateOffer({
    programId,
    expectedClusterGenesisHash: clusterGenesisHash,
    canonicalOffer,
    maker: maker.publicKey,
    makerStateExists: false,
    giveNfts: [{ source, mint: giveMint }],
  });
  const recentBlockhash = key(11).toBase58();
  const built = buildDeterministicLegacyTransaction({
    payer: maker.publicKey,
    recentBlockhash,
    instructions: reviewed.instructions,
  });
  const command: ReviewedTransactionCommand = {
    type: 'SIGN_REVIEWED_TRANSACTION',
    tabId: 7,
    origin: 'https://collectorcrypt.com',
    routeKey: 'https://collectorcrypt.com/assets/solana/example',
    targetMint,
    walletId: 'standard:phantom',
    address: maker.publicKey.toBase58(),
    chain: 'solana:localnet',
    transactionBase64: bytesToBase64(built.serializedTransaction),
    transactionKind: 'legacy',
    timeoutMs: 60_000,
    review: {
      action: 'create_prep',
      payer: maker.publicKey.toBase58(),
      recentBlockhash,
      expectedClusterGenesisHash: clusterGenesisHash,
      programId,
      canonicalOfferBase64: bytesToBase64(canonicalOffer),
      makerStateExists: false,
      giveNfts: [{ source, mint: giveMint }],
    },
  };
  return { maker, command, canonicalOffer, programId, clusterGenesisHash, giveMint, source };
}

async function createCancelCommand(
  fixture: Awaited<ReturnType<typeof createFixture>>,
): Promise<ReviewedTransactionCommand> {
  const reviewed = await buildReviewedDeskCancelOffer({
    programId: fixture.programId,
    expectedClusterGenesisHash: fixture.clusterGenesisHash,
    canonicalOffer: fixture.canonicalOffer,
    maker: fixture.maker.publicKey,
  });
  const recentBlockhash = key(11).toBase58();
  const built = buildDeterministicLegacyTransaction({
    payer: fixture.maker.publicKey,
    recentBlockhash,
    instructions: reviewed.instructions,
  });
  return {
    ...fixture.command,
    transactionBase64: bytesToBase64(built.serializedTransaction),
    review: {
      action: 'cancel',
      payer: fixture.maker.publicKey.toBase58(),
      recentBlockhash,
      expectedClusterGenesisHash: fixture.clusterGenesisHash,
      programId: fixture.programId,
      canonicalOfferBase64: bytesToBase64(fixture.canonicalOffer),
    },
  };
}

type HarnessOptions = {
  action?: 'create_prep' | 'cancel';
  maxGiveNfts?: number;
  economicActionsEnabled?: boolean;
  protocolPaused?: boolean | ((observation: number) => boolean);
  apiUsdcMint?: string;
  chainUsdcMint?: string;
  apiTokenPrograms?: readonly string[];
  chainTokenPrograms?: readonly string[];
  chainFeeBps?: number;
  blockHeight?: () => string;
  now?: () => number;
  authenticatedDocument?: AuthenticatedDocumentBinding;
  context?: (
    phase: ExecutionPhase,
    authenticatedDocument: AuthenticatedDocumentBinding,
  ) => Promise<void>;
  actionState?: (
    phase: 'simulation' | 'wallet_prompt' | 'post_wallet' | 'send',
    minContextSlot: number,
  ) => Promise<{ observedSlot: number }>;
  wallet?: (
    command: ReviewedTransactionCommand,
    authenticatedDocument: AuthenticatedDocumentBinding,
  ) => Promise<{ signedTransactionBase64: string }>;
  walletBoundary?: (
    command: ReviewedTransactionCommand,
    authenticatedDocument: AuthenticatedDocumentBinding,
    onWalletInvocationStarted: () => void,
    assertInvocationReady: () => Promise<void>,
  ) => Promise<{ signedTransactionBase64: string }>;
  simulate?: (input: {
    minContextSlot?: number;
  }) => Promise<{ observedSlot: number; unitsConsumed: number | null }>;
  send?: (transaction: Uint8Array, minContextSlot?: number) => Promise<string>;
  observe?: () => Promise<{
    observedBlockHeight: string;
    observedSlot: number;
    status: 'not_found' | 'processed' | 'confirmed' | 'finalized' | 'failed';
    code?: 'UNKNOWN_PROGRAM_ERROR';
  }>;
};

async function harness(options: HarnessOptions = {}) {
  const baseFixture = await createFixture();
  const fixture = {
    ...baseFixture,
    command:
      options.action === 'cancel' ? await createCancelCommand(baseFixture) : baseFixture.command,
  };
  const storage = new MemoryStorage();
  const now = options.now ?? (() => NOW_MS);
  const store = new TransactionWorkflowStore(storage, now);
  const walletImplementation =
    options.wallet ??
    (async (command: ReviewedTransactionCommand) => {
      const transaction = VersionedTransaction.deserialize(
        base64ToBytes(command.transactionBase64),
      );
      transaction.sign([fixture.maker]);
      return { signedTransactionBase64: bytesToBase64(transaction.serialize()) };
    });
  const wallet = vi.fn(walletImplementation);
  let chainDomainObservations = 0;
  const executor = new TransactionWorkflowExecutor({
    store,
    rpcUrl: 'http://127.0.0.1:8899',
    configuredProgramId: fixture.programId,
    configuredChain: 'solana:localnet',
    now,
    economicActionsEnabled: () => options.economicActionsEnabled ?? true,
    assertExecutionContext: async (_command, phase, authenticatedDocument) =>
      options.context?.(phase, authenticatedDocument),
    assertFinalizedActionState: async (_command, phase, minContextSlot) =>
      options.actionState?.(phase, minContextSlot) ?? { observedSlot: minContextSlot },
    getApiProtocolDomain: async () => ({
      cluster: 'localnet',
      clusterGenesisHash: fixture.clusterGenesisHash,
      programId: fixture.programId,
      usdcMint: options.apiUsdcMint ?? key(7).toBase58(),
      allowedTokenPrograms: options.apiTokenPrograms ?? [TOKEN_PROGRAM],
      finality: 'finalized',
      feeBps: 0,
      maxGiveNfts: options.maxGiveNfts ?? 2,
    }),
    getChainDomain: async () => {
      chainDomainObservations += 1;
      return {
        genesisHash: fixture.clusterGenesisHash,
        programId: fixture.programId,
        protocolConfigAddress: key(30).toBase58(),
        protocolConfigAdmin: key(31).toBase58(),
        protocolConfigPaused:
          typeof options.protocolPaused === 'function'
            ? options.protocolPaused(chainDomainObservations)
            : (options.protocolPaused ?? false),
        protocolConfigFeeBps: options.chainFeeBps ?? 0,
        protocolConfigUsdcMint: options.chainUsdcMint ?? key(7).toBase58(),
        protocolConfigGenesisHash: fixture.clusterGenesisHash,
        protocolConfigAllowedTokenPrograms: options.chainTokenPrograms ?? [TOKEN_PROGRAM],
        protocolConfigMaxGiveNfts: options.maxGiveNfts ?? 2,
        protocolConfigBump: 255,
        observedSlot: 10,
      };
    },
    getBlockHeight: async () => options.blockHeight?.() ?? '10',
    requestWalletSignature:
      options.walletBoundary ??
      (async (command, authenticatedDocument, onWalletInvocationStarted, assertInvocationReady) => {
        await assertInvocationReady();
        onWalletInvocationStarted();
        return wallet(command, authenticatedDocument);
      }),
    simulate: async (input) =>
      options.simulate?.(
        input.minContextSlot === undefined ? {} : { minContextSlot: input.minContextSlot },
      ) ?? {
        observedSlot: 11,
        unitsConsumed: 100,
      },
    send: async ({ transaction, minContextSlot }) => {
      if (options.send) return options.send(transaction, minContextSlot);
      return encodeBase58(VersionedTransaction.deserialize(transaction).signatures[0]!);
    },
    getSignatureObservation: async () =>
      options.observe?.() ?? {
        observedBlockHeight: '11',
        observedSlot: 11,
        status: 'not_found',
      },
  });
  const workflowId = 'create:test';
  const prepare = () =>
    executor.prepare({
      workflowId,
      reviewedTransaction: fixture.command,
      authenticatedDocument: options.authenticatedDocument ?? DOCUMENT_A,
      lastValidBlockHeight: '50',
      expiresAtMs: now() + 60 * 60_000,
    });
  return { ...fixture, executor, storage, store, wallet, workflowId, prepare };
}

async function prepareAndSimulate(value: Awaited<ReturnType<typeof harness>>) {
  await value.prepare();
  return value.executor.simulate(value.workflowId);
}

async function prepareSimulateAndSign(value: Awaited<ReturnType<typeof harness>>) {
  await prepareAndSimulate(value);
  return value.executor.sign(value.workflowId);
}

describe('persisted transaction workflow execution', () => {
  it('accepts an admin-lowered matching max=1 and rejects review data above the safe max=2', async () => {
    const lowered = await harness({ maxGiveNfts: 1 });
    await expect(lowered.prepare()).resolves.toMatchObject({
      orchestration: { phase: 'awaiting_simulation' },
    });

    const value = await harness();
    const source =
      value.command.review.action === 'create_prep' ? value.command.review.giveNfts[0]! : null;
    expect(source).not.toBeNull();
    expect(
      ReviewedTransactionCommandSchema.safeParse({
        ...value.command,
        review: {
          ...value.command.review,
          giveNfts: [source, source, source],
        },
      }).success,
    ).toBe(false);
  });

  it('binds fee, USDC mint, and the exact active token-program slice', async () => {
    for (const options of [
      { chainFeeBps: 1 },
      { chainUsdcMint: key(88).toBase58() },
      { chainTokenPrograms: [TOKEN_PROGRAM, key(89).toBase58()] },
    ] satisfies HarnessOptions[]) {
      const value = await harness(options);
      await expect(value.prepare()).rejects.toThrow(/ProtocolConfig.*disagree|domain disagree/i);
    }
  });

  it('blocks create while paused but allows reviewed cancel cleanup', async () => {
    const create = await harness({ protocolPaused: true });
    await expect(create.prepare()).rejects.toThrow(/domain disagree/i);

    const cancel = await harness({ action: 'cancel', protocolPaused: true });
    await expect(cancel.prepare()).resolves.toMatchObject({
      reviewedTransaction: { review: { action: 'cancel' } },
      orchestration: { phase: 'awaiting_simulation' },
    });
  });

  it('rejects full-review storage tamper even when approval transaction bytes are unchanged', async () => {
    const value = await harness();
    await value.prepare();
    const stored = value.storage.onlyRecord();
    const record = structuredClone(stored.value) as {
      reviewedTransaction: ReviewedTransactionCommand;
    } & Record<string, unknown>;
    const changedTarget = key(90).toBase58();
    const offer = encodeCanonicalOffer({
      version: 1,
      chain: 'solana',
      clusterGenesisHash: value.clusterGenesisHash,
      programId: value.programId,
      maker: value.maker.publicKey.toBase58(),
      taker: null,
      get: [
        {
          type: 'nft',
          mint: changedTarget,
          tokenProgram: key(6).toBase58(),
          amount: '1',
        },
      ],
      give: [
        {
          type: 'nft',
          mint: value.giveMint,
          tokenProgram: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
          amount: '1',
        },
      ],
      expiryUnix: '2000000100',
      nonce: '7',
      salt: 'ab'.repeat(32),
    });
    record.reviewedTransaction = {
      ...record.reviewedTransaction,
      targetMint: changedTarget,
      review: {
        ...record.reviewedTransaction.review,
        canonicalOfferBase64: bytesToBase64(offer),
      },
    } as ReviewedTransactionCommand;
    value.storage.values.set(stored.key, record);
    await expect(value.store.get(value.workflowId)).rejects.toThrow(/binding was tampered/);
  });

  it('binds the background-authenticated document epoch into persisted workflow identity', async () => {
    const value = await harness();
    await value.prepare();
    const stored = value.storage.onlyRecord();
    value.storage.values.set(stored.key, {
      ...stored.value,
      authenticatedDocument: DOCUMENT_B,
    });
    await expect(value.store.get(value.workflowId)).rejects.toThrow(/binding was tampered/);
  });

  it('rejects a stale revision replacement', async () => {
    const value = await harness();
    const current = await value.prepare();
    const first = await updateTransactionWorkflowRecord(current, {}, NOW_MS);
    const competing = await updateTransactionWorkflowRecord(current, {}, NOW_MS);
    await value.store.replace(current, first);
    await expect(value.store.replace(current, competing)).rejects.toThrow(/changed concurrently/);
  });

  it('cannot skip simulation to reach a wallet prompt', async () => {
    const wallet = vi.fn();
    const value = await harness({ wallet });
    await value.prepare();
    await expect(value.executor.sign(value.workflowId)).rejects.toThrow(/not available/);
    expect(wallet).not.toHaveBeenCalled();
  });

  it('allows page-bound simulation with no wallet session and economic actions disabled', async () => {
    const phases: string[] = [];
    const value = await harness({
      economicActionsEnabled: false,
      context: async (phase) => {
        phases.push(phase);
      },
    });
    await value.prepare();
    await expect(value.executor.simulate(value.workflowId)).resolves.toMatchObject({
      orchestration: { phase: 'awaiting_signature' },
    });
    expect(phases).toEqual(['prepare', 'simulation']);
    expect(value.wallet).not.toHaveBeenCalled();
    await expect(value.executor.sign(value.workflowId)).rejects.toThrow(
      /Economic actions remain disabled/,
    );
  });

  it('serializes concurrent simulation calls and runs the RPC side effect once', async () => {
    const simulate = vi.fn(async (input: { minContextSlot?: number }) => {
      expect(input.minContextSlot).toBe(10);
      return { observedSlot: 11, unitsConsumed: 100 };
    });
    const value = await harness({ simulate });
    await value.prepare();
    const results = await Promise.allSettled([
      value.executor.simulate(value.workflowId),
      value.executor.simulate(value.workflowId),
    ]);
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  });

  it('checks route/session immediately before simulation', async () => {
    const simulate = vi.fn();
    const value = await harness({
      context: async (phase) => {
        if (phase === 'simulation') throw new Error('ROUTE_CHANGED');
      },
      simulate,
    });
    await value.prepare();
    const record = await value.executor.simulate(value.workflowId);
    expect(record.orchestration.phase).toBe('failed');
    expect(simulate).not.toHaveBeenCalled();
  });

  it('rejects altered wallet bytes, persists no signed state, and retains the ambiguous prompt claim', async () => {
    const value = await harness({
      wallet: async (command) => {
        const bytes = base64ToBytes(command.transactionBase64);
        bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
        return { signedTransactionBase64: bytesToBase64(bytes) };
      },
    });
    await prepareAndSimulate(value);
    await expect(value.executor.sign(value.workflowId)).rejects.toThrow();
    const record = await value.store.get(value.workflowId);
    expect(record).toMatchObject({
      signedTransactionBase64: null,
      walletPromptClaim: expect.any(Object),
      orchestration: { phase: 'awaiting_signature', signedTransactionDigest: null },
    });
    await expect(value.executor.sign(value.workflowId)).rejects.toThrow(/not available/);
    expect(value.wallet).toHaveBeenCalledOnce();
    await value.executor.acknowledgeInterruptedWalletPrompt(value.workflowId);
    await expect(value.store.get(value.workflowId)).resolves.toBeNull();
  });

  it('runs concurrent explicit sign calls as one wallet prompt', async () => {
    const value = await harness();
    await prepareAndSimulate(value);
    const results = await Promise.allSettled([
      value.executor.sign(value.workflowId),
      value.executor.sign(value.workflowId),
    ]);
    expect(value.wallet).toHaveBeenCalledTimes(1);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect((await value.store.get(value.workflowId))?.orchestration.phase).toBe('awaiting_send');
  });

  it('keeps an interrupted prompt claimed until an explicit acknowledgement', async () => {
    const wallet = vi.fn();
    const value = await harness({ wallet });
    const simulated = await prepareAndSimulate(value);
    const claimed = await updateTransactionWorkflowRecord(
      simulated,
      {
        walletPromptClaim: {
          generation: simulated.orchestration.generation,
          requestId: '7de4ba54-d1c8-4df3-9e3d-6b3047160f72',
          requestedAtMs: NOW_MS,
        },
      },
      NOW_MS,
    );
    await value.store.replace(simulated, claimed);
    await expect(value.executor.sign(value.workflowId)).rejects.toThrow(/not available/);
    expect(wallet).not.toHaveBeenCalled();
    const recovered = await value.executor.acknowledgeInterruptedWalletPrompt(value.workflowId);
    expect(recovered).toBeNull();
    await expect(value.store.get(value.workflowId)).resolves.toBeNull();
    expect(wallet).not.toHaveBeenCalled();
  });

  it('explicitly abandons only an unattempted old-document workflow', async () => {
    const value = await harness();
    await prepareSimulateAndSign(value);
    await expect(value.executor.abandonUnattemptedWorkflow(value.workflowId)).resolves.toBeNull();
    await expect(value.store.get(value.workflowId)).resolves.toBeNull();

    const attempted = await harness();
    await prepareSimulateAndSign(attempted);
    await attempted.executor.send(attempted.workflowId);
    await expect(
      attempted.executor.abandonUnattemptedWorkflow(attempted.workflowId),
    ).rejects.toThrow(/must remain available for observation/);
  });

  it('checks execution context immediately before a wallet prompt and clears a known failed claim', async () => {
    const wallet = vi.fn();
    const value = await harness({
      wallet,
      context: async (phase) => {
        if (phase === 'wallet_prompt') throw new Error('SESSION_CHANGED');
      },
    });
    await prepareAndSimulate(value);
    await expect(value.executor.sign(value.workflowId)).rejects.toThrow(/SESSION_CHANGED/);
    expect(wallet).not.toHaveBeenCalled();
    expect((await value.store.get(value.workflowId))?.walletPromptClaim).toBeNull();
  });

  it('allows no wallet prompt after a same-route document reload', async () => {
    let currentDocument: AuthenticatedDocumentBinding = DOCUMENT_A;
    const wallet = vi.fn();
    const value = await harness({
      wallet,
      context: async (_phase, expectedDocument) => {
        if (
          expectedDocument.documentId !== currentDocument.documentId ||
          expectedDocument.documentEpoch !== currentDocument.documentEpoch
        ) {
          throw new Error('DOCUMENT_CHANGED');
        }
      },
    });
    await prepareAndSimulate(value);
    currentDocument = DOCUMENT_B;
    await expect(value.executor.sign(value.workflowId)).rejects.toThrow(/DOCUMENT_CHANGED/);
    expect(wallet).not.toHaveBeenCalled();
    expect((await value.store.get(value.workflowId))?.walletPromptClaim).toBeNull();
  });

  it('retains an ambiguous claim when the document reloads after the wallet prompt', async () => {
    let currentDocument: AuthenticatedDocumentBinding = DOCUMENT_A;
    const value = await harness({
      context: async (phase, expectedDocument) => {
        if (phase === 'post_wallet') currentDocument = DOCUMENT_B;
        if (
          expectedDocument.documentId !== currentDocument.documentId ||
          expectedDocument.documentEpoch !== currentDocument.documentEpoch
        ) {
          throw new Error('DOCUMENT_CHANGED');
        }
      },
    });
    await prepareAndSimulate(value);
    await expect(value.executor.sign(value.workflowId)).rejects.toThrow(/DOCUMENT_CHANGED/);
    expect(value.wallet).toHaveBeenCalledOnce();
    expect(await value.store.get(value.workflowId)).toMatchObject({
      signedTransactionBase64: null,
      walletPromptClaim: expect.any(Object),
    });
    await expect(value.executor.sign(value.workflowId)).rejects.toThrow(/not available/);
    expect(value.wallet).toHaveBeenCalledOnce();
  });

  it('rechecks document identity after action-state RPC immediately before prompting', async () => {
    let currentDocument: AuthenticatedDocumentBinding = DOCUMENT_A;
    const value = await harness({
      context: async (_phase, expectedDocument) => {
        if (expectedDocument.documentEpoch !== currentDocument.documentEpoch) {
          throw new Error('DOCUMENT_CHANGED');
        }
      },
      actionState: async (phase, minContextSlot) => {
        if (phase === 'wallet_prompt') currentDocument = DOCUMENT_B;
        return { observedSlot: minContextSlot };
      },
    });
    await prepareAndSimulate(value);
    await expect(value.executor.sign(value.workflowId)).rejects.toThrow(/DOCUMENT_CHANGED/);
    expect(value.wallet).not.toHaveBeenCalled();
    expect((await value.store.get(value.workflowId))?.walletPromptClaim).toBeNull();
  });

  it('threads the persisted document into the nested signing boundary before provider use', async () => {
    let currentDocument: AuthenticatedDocumentBinding = DOCUMENT_A;
    const provider = vi.fn();
    const value = await harness({
      context: async (phase, expectedDocument) => {
        if (phase === 'wallet_prompt') currentDocument = DOCUMENT_B;
        // Model the outer check racing with a reload after it returns; the
        // nested boundary receives and checks the persisted A identity.
        if (expectedDocument.documentEpoch !== DOCUMENT_A.documentEpoch) {
          throw new Error('TEST_EXPECTED_PERSISTED_DOCUMENT');
        }
      },
      walletBoundary: async (_command, expectedDocument, onWalletInvocationStarted) => {
        if (expectedDocument.documentEpoch !== currentDocument.documentEpoch) {
          throw new Error('DOCUMENT_CHANGED');
        }
        onWalletInvocationStarted();
        return provider();
      },
    });
    await prepareAndSimulate(value);
    await expect(value.executor.sign(value.workflowId)).rejects.toThrow(/DOCUMENT_CHANGED/);
    expect(provider).not.toHaveBeenCalled();
    expect((await value.store.get(value.workflowId))?.walletPromptClaim).toBeNull();
  });

  it('rechecks full finalized action state before prompting and prompts zero times after source drift', async () => {
    const value = await harness({
      actionState: async (phase, minContextSlot) => {
        expect(minContextSlot).toBe(10);
        if (phase === 'wallet_prompt') throw new Error('SOURCE_DELEGATE_MISSING');
        return { observedSlot: minContextSlot };
      },
    });
    await prepareAndSimulate(value);
    await expect(value.executor.sign(value.workflowId)).rejects.toThrow(/SOURCE_DELEGATE_MISSING/);
    expect(value.wallet).not.toHaveBeenCalled();
    expect((await value.store.get(value.workflowId))?.walletPromptClaim).toBeNull();
  });

  it('reruns complete action state inside the nested boundary immediately before provider invocation', async () => {
    let walletPromptChecks = 0;
    const provider = vi.fn();
    const value = await harness({
      actionState: async (phase, minContextSlot) => {
        if (phase === 'wallet_prompt') {
          walletPromptChecks += 1;
          if (walletPromptChecks === 2) throw new Error('DESTINATION_FROZEN');
        }
        return { observedSlot: minContextSlot };
      },
      walletBoundary: async (
        _command,
        _document,
        onWalletInvocationStarted,
        assertInvocationReady,
      ) => {
        await assertInvocationReady();
        onWalletInvocationStarted();
        return provider();
      },
    });
    await prepareAndSimulate(value);
    await expect(value.executor.sign(value.workflowId)).rejects.toThrow(/DESTINATION_FROZEN/);
    expect(walletPromptChecks).toBe(2);
    expect(provider).not.toHaveBeenCalled();
    expect((await value.store.get(value.workflowId))?.walletPromptClaim).toBeNull();
  });

  it('rechecks page and full finalized action state after a long prompt before persisting bytes', async () => {
    const phases: string[] = [];
    const value = await harness({
      actionState: async (phase, minContextSlot) => {
        phases.push(phase);
        if (phase === 'post_wallet') throw new Error('MAKER_SOURCE_BALANCE_CHANGED');
        return { observedSlot: minContextSlot };
      },
    });
    await prepareAndSimulate(value);
    await expect(value.executor.sign(value.workflowId)).rejects.toThrow(
      /MAKER_SOURCE_BALANCE_CHANGED/,
    );
    expect(value.wallet).toHaveBeenCalledOnce();
    expect(phases).toEqual(['simulation', 'wallet_prompt', 'wallet_prompt', 'post_wallet']);
    expect(await value.store.get(value.workflowId)).toMatchObject({
      signedTransactionBase64: null,
      walletPromptClaim: expect.any(Object),
      orchestration: { phase: 'awaiting_signature' },
    });
  });

  it('retains the prompt claim when the document changes during post-wallet action-state RPC', async () => {
    let currentDocument: AuthenticatedDocumentBinding = DOCUMENT_A;
    const value = await harness({
      context: async (_phase, expectedDocument) => {
        if (expectedDocument.documentEpoch !== currentDocument.documentEpoch) {
          throw new Error('DOCUMENT_CHANGED');
        }
      },
      actionState: async (phase, minContextSlot) => {
        if (phase === 'post_wallet') currentDocument = DOCUMENT_B;
        return { observedSlot: minContextSlot };
      },
    });
    await prepareAndSimulate(value);
    await expect(value.executor.sign(value.workflowId)).rejects.toThrow(/DOCUMENT_CHANGED/);
    expect(value.wallet).toHaveBeenCalledOnce();
    expect(await value.store.get(value.workflowId)).toMatchObject({
      signedTransactionBase64: null,
      walletPromptClaim: expect.any(Object),
    });
  });

  it('polls a crash-persisted send claim and never resends attempted bytes', async () => {
    const send = vi.fn(async (transaction: Uint8Array) =>
      encodeBase58(VersionedTransaction.deserialize(transaction).signatures[0]!),
    );
    const observe = vi.fn(async () => ({
      observedBlockHeight: '11',
      observedSlot: 11,
      status: 'not_found' as const,
    }));
    const value = await harness({ send, observe, blockHeight: () => '11' });
    const signed = await prepareSimulateAndSign(value);
    const claimed = await updateTransactionWorkflowRecord(
      signed,
      {
        sendClaim: {
          generation: signed.orchestration.generation,
          signedTransactionDigest: signed.orchestration.signedTransactionDigest!,
          signature: signed.orchestration.signature!,
          requestedAtMs: NOW_MS,
        },
      },
      NOW_MS,
    );
    await value.store.replace(signed, claimed);
    const recovered = await value.executor.send(value.workflowId);
    expect(recovered.orchestration.phase).toBe('confirming');
    expect(observe).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    await value.executor.send(value.workflowId);
    expect(send).not.toHaveBeenCalled();
  });

  it('polls a crash send claim after a same-route reload with zero send/provider calls', async () => {
    let currentDocument: AuthenticatedDocumentBinding = DOCUMENT_A;
    const send = vi.fn();
    const observe = vi.fn(async () => ({
      observedBlockHeight: '11',
      observedSlot: 11,
      status: 'not_found' as const,
    }));
    const value = await harness({
      context: async (phase, expectedDocument) => {
        if (
          phase !== 'recovery_observe' &&
          expectedDocument.documentEpoch !== currentDocument.documentEpoch
        ) {
          throw new Error('DOCUMENT_CHANGED');
        }
      },
      send,
      observe,
    });
    const signed = await prepareSimulateAndSign(value);
    const claimed = await updateTransactionWorkflowRecord(
      signed,
      {
        sendClaim: {
          generation: signed.orchestration.generation,
          signedTransactionDigest: signed.orchestration.signedTransactionDigest!,
          signature: signed.orchestration.signature!,
          requestedAtMs: NOW_MS,
        },
      },
      NOW_MS,
    );
    await value.store.replace(signed, claimed);
    currentDocument = DOCUMENT_B;
    await expect(value.executor.send(value.workflowId)).resolves.toMatchObject({
      orchestration: { phase: 'confirming', sendAttempts: 1 },
    });
    expect(observe).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(value.wallet).toHaveBeenCalledOnce();
  });

  it('lets a reloaded document observe an attempted signature but never resend it', async () => {
    let currentDocument: AuthenticatedDocumentBinding = DOCUMENT_A;
    const send = vi.fn(async (transaction: Uint8Array) =>
      encodeBase58(VersionedTransaction.deserialize(transaction).signatures[0]!),
    );
    const observe = vi.fn(async () => ({
      observedBlockHeight: '11',
      observedSlot: 11,
      status: 'not_found' as const,
    }));
    const value = await harness({
      context: async (phase, expectedDocument) => {
        if (
          phase !== 'recovery_observe' &&
          expectedDocument.documentEpoch !== currentDocument.documentEpoch
        ) {
          throw new Error('DOCUMENT_CHANGED');
        }
      },
      send,
      observe,
    });
    await prepareSimulateAndSign(value);
    await value.executor.send(value.workflowId);
    await value.executor.observe(value.workflowId);
    currentDocument = DOCUMENT_B;
    await expect(value.executor.observe(value.workflowId)).resolves.toMatchObject({
      orchestration: { phase: 'confirming', sendAttempts: 1 },
    });
    expect(observe).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledOnce();
    await expect(value.executor.send(value.workflowId)).resolves.toMatchObject({
      orchestration: { phase: 'confirming', sendAttempts: 1 },
    });
    expect(send).toHaveBeenCalledOnce();
  });

  it('rejects an unsent awaiting-send workflow after reload', async () => {
    let currentDocument: AuthenticatedDocumentBinding = DOCUMENT_A;
    const send = vi.fn();
    const value = await harness({
      context: async (phase, expectedDocument) => {
        if (
          phase !== 'recovery_observe' &&
          expectedDocument.documentEpoch !== currentDocument.documentEpoch
        ) {
          throw new Error('DOCUMENT_CHANGED');
        }
      },
      send,
    });
    await prepareSimulateAndSign(value);
    currentDocument = DOCUMENT_B;
    await expect(value.executor.send(value.workflowId)).rejects.toThrow(/DOCUMENT_CHANGED/);
    expect(send).not.toHaveBeenCalled();
  });

  it('polls an already-attempted signature after canonical offer expiry', async () => {
    const observe = vi.fn(async () => ({
      observedBlockHeight: '11',
      observedSlot: 11,
      status: 'not_found' as const,
    }));
    const value = await harness({ observe });
    await prepareSimulateAndSign(value);
    await value.executor.send(value.workflowId);
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2_000_000_001_000));
    try {
      await expect(value.executor.observe(value.workflowId)).resolves.toMatchObject({
        orchestration: { phase: 'confirming', sendAttempts: 1 },
      });
    } finally {
      vi.useRealTimers();
    }
    expect(observe).toHaveBeenCalledOnce();
  });

  it('treats a returned signature mismatch as ambiguous and keeps the reviewed signature', async () => {
    const wrongSignature = encodeBase58(new Uint8Array(64).fill(99));
    const value = await harness({ send: async () => wrongSignature });
    const signed = await prepareSimulateAndSign(value);
    const sent = await value.executor.send(value.workflowId);
    expect(sent.orchestration).toMatchObject({
      phase: 'confirming',
      signature: signed.orchestration.signature,
      confirmationStatus: 'not_found',
    });
  });

  it('re-observes the full finalized domain after context and immediately before send', async () => {
    const send = vi.fn();
    const value = await harness({
      // prepare, simulate, sign-pre, sign-post, send-pre are unpaused; the
      // required final observation after the send context sees the pause.
      protocolPaused: (observation) => observation >= 6,
      send,
    });
    await prepareSimulateAndSign(value);
    await expect(value.executor.send(value.workflowId)).rejects.toThrow(/domain disagree/i);
    expect(send).not.toHaveBeenCalled();
  });

  it('serializes duplicate sends and never resends an already-attempted signature', async () => {
    const sentBytes: string[] = [];
    const send = vi.fn(async (transaction: Uint8Array, minContextSlot?: number) => {
      expect(minContextSlot).toBe(10);
      sentBytes.push(bytesToBase64(transaction));
      return encodeBase58(VersionedTransaction.deserialize(transaction).signatures[0]!);
    });
    const observe = vi.fn(async () => ({
      observedBlockHeight: '11',
      observedSlot: 11,
      status: 'not_found' as const,
    }));
    const value = await harness({ send, observe, blockHeight: () => '11' });
    await prepareSimulateAndSign(value);
    await Promise.allSettled([
      value.executor.send(value.workflowId),
      value.executor.send(value.workflowId),
    ]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(observe).toHaveBeenCalledTimes(1);

    await value.executor.send(value.workflowId);
    await value.executor.observe(value.workflowId);
    await value.executor.send(value.workflowId);
    await value.executor.observe(value.workflowId);
    await value.executor.send(value.workflowId);
    expect(send).toHaveBeenCalledTimes(1);
    expect(new Set(sentBytes)).toHaveLength(1);
  });

  it('continues exact-signature observation after review TTL without resend, bounded to 24h', async () => {
    let nowMs = NOW_MS;
    const send = vi.fn(async (transaction: Uint8Array) =>
      encodeBase58(VersionedTransaction.deserialize(transaction).signatures[0]!),
    );
    const observe = vi.fn(async () => ({
      observedBlockHeight: '11',
      observedSlot: 11,
      status: 'not_found' as const,
    }));
    const value = await harness({ now: () => nowMs, send, observe });
    await prepareSimulateAndSign(value);
    await value.executor.send(value.workflowId);
    await value.executor.observe(value.workflowId);
    expect(send).toHaveBeenCalledOnce();

    nowMs = NOW_MS + 2 * 60 * 60_000;
    const recovery = await value.executor.send(value.workflowId);
    expect(recovery.orchestration.phase).toBe('confirming');
    expect(observe).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledOnce();

    nowMs = NOW_MS + 24 * 60 * 60_000;
    await expect(value.store.get(value.workflowId)).rejects.toThrow(/recovery expired/);
    await expect(value.store.purgeInvalidExpiredOrRetainedTerminal()).resolves.toBe(1);
    expect(value.storage.values.size).toBe(0);
  });

  it('expires before send without invoking RPC, and after send waits for not_found proof', async () => {
    let height = '10';
    const send = vi.fn(async (transaction: Uint8Array) =>
      encodeBase58(VersionedTransaction.deserialize(transaction).signatures[0]!),
    );
    const value = await harness({ blockHeight: () => height, send });
    await prepareSimulateAndSign(value);
    height = '51';
    const expired = await value.executor.send(value.workflowId);
    expect(expired.orchestration.phase).toBe('needs_rebuild');
    expect(send).not.toHaveBeenCalled();

    const second = await harness({
      send,
      observe: async () => ({
        observedBlockHeight: '51',
        observedSlot: 51,
        status: 'not_found',
      }),
    });
    await prepareSimulateAndSign(second);
    await second.executor.send(second.workflowId);
    const after = await second.executor.observe(second.workflowId);
    expect(after.orchestration.phase).toBe('needs_rebuild');
  });

  it('polls an attempted signature before height expiry and finalizes a transaction that landed', async () => {
    let observation = 0;
    let height = '10';
    const send = vi.fn(async (transaction: Uint8Array) =>
      encodeBase58(VersionedTransaction.deserialize(transaction).signatures[0]!),
    );
    const value = await harness({
      send,
      blockHeight: () => height,
      observe: async () => {
        observation += 1;
        return observation === 1
          ? { observedBlockHeight: '11', observedSlot: 11, status: 'not_found' }
          : { observedBlockHeight: '51', observedSlot: 51, status: 'finalized' };
      },
    });
    await prepareSimulateAndSign(value);
    await value.executor.send(value.workflowId);
    const provisional = await value.executor.observe(value.workflowId);
    expect(provisional.orchestration.phase).toBe('confirming');

    height = '51';
    const finalized = await value.executor.send(value.workflowId);
    expect(finalized.orchestration.phase).toBe('finalized');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('checks page/owner before send and avoids a claim when failure precedes send preparation', async () => {
    const send = vi.fn();
    const value = await harness({
      context: async (phase) => {
        if (phase === 'send') throw new Error('OWNER_CHANGED');
      },
      send,
    });
    await prepareSimulateAndSign(value);
    await expect(value.executor.send(value.workflowId)).rejects.toThrow(/OWNER_CHANGED/);
    expect(send).not.toHaveBeenCalled();
    expect((await value.store.get(value.workflowId))?.sendClaim).toBeNull();
  });

  it('rechecks document identity after action-state RPC immediately before send', async () => {
    let currentDocument: AuthenticatedDocumentBinding = DOCUMENT_A;
    const send = vi.fn();
    const value = await harness({
      context: async (_phase, expectedDocument) => {
        if (expectedDocument.documentEpoch !== currentDocument.documentEpoch) {
          throw new Error('DOCUMENT_CHANGED');
        }
      },
      actionState: async (phase, minContextSlot) => {
        if (phase === 'send') currentDocument = DOCUMENT_B;
        return { observedSlot: minContextSlot };
      },
      send,
    });
    await prepareSimulateAndSign(value);
    await expect(value.executor.send(value.workflowId)).rejects.toThrow(/DOCUMENT_CHANGED/);
    expect(send).not.toHaveBeenCalled();
    expect((await value.store.get(value.workflowId))?.sendClaim).toBeNull();
    expect((await value.store.get(value.workflowId))?.orchestration.sendAttempts).toBe(0);
  });

  it('never sends when the review expires inside the final send context check', async () => {
    let nowMs = NOW_MS;
    let sendContextCalls = 0;
    const send = vi.fn();
    const value = await harness({
      now: () => nowMs,
      context: async (phase) => {
        if (phase === 'send') {
          sendContextCalls += 1;
          if (sendContextCalls === 2) nowMs = NOW_MS + 60 * 60_000;
        }
      },
      send,
    });
    await prepareSimulateAndSign(value);
    await expect(value.executor.send(value.workflowId)).rejects.toMatchObject({
      code: 'BLOCKHASH_EXPIRED',
    });
    expect(send).not.toHaveBeenCalled();
    expect(await value.store.get(value.workflowId)).toBeNull();
  });

  it('allows no observation RPC for an unsent workflow after a same-route reload', async () => {
    let currentDocument: AuthenticatedDocumentBinding = DOCUMENT_A;
    const observe = vi.fn(async () => ({
      observedBlockHeight: '11',
      observedSlot: 11,
      status: 'not_found' as const,
    }));
    const value = await harness({
      context: async (_phase, expectedDocument) => {
        if (expectedDocument.documentEpoch !== currentDocument.documentEpoch) {
          throw new Error('DOCUMENT_CHANGED');
        }
      },
      observe,
    });
    await prepareSimulateAndSign(value);
    currentDocument = DOCUMENT_B;
    await expect(value.executor.observe(value.workflowId)).rejects.toThrow(/DOCUMENT_CHANGED/);
    expect(observe).not.toHaveBeenCalled();
  });

  it('rechecks complete finalized action state immediately before send and invokes RPC zero times after drift', async () => {
    const send = vi.fn();
    const value = await harness({
      actionState: async (phase, minContextSlot) => {
        if (phase === 'send') throw new Error('CANCEL_RECEIPT_CHANGED');
        return { observedSlot: minContextSlot };
      },
      send,
    });
    await prepareSimulateAndSign(value);
    await expect(value.executor.send(value.workflowId)).rejects.toThrow(/CANCEL_RECEIPT_CHANGED/);
    expect(send).not.toHaveBeenCalled();
    expect((await value.store.get(value.workflowId))?.sendClaim).toBeNull();
    expect((await value.store.get(value.workflowId))?.orchestration.sendAttempts).toBe(0);
  });

  it('retains authenticated ambiguity once the send RPC invocation starts and throws', async () => {
    const send = vi.fn(async () => {
      throw new Error('connection reset after request write');
    });
    const value = await harness({ send });
    await prepareSimulateAndSign(value);
    const after = await value.executor.send(value.workflowId);
    expect(send).toHaveBeenCalledOnce();
    expect(after.sendClaim).toBeNull();
    expect(after.orchestration).toMatchObject({ phase: 'confirming', sendAttempts: 1 });
  });

  it('returns finalized and failed terminal observations idempotently', async () => {
    for (const terminal of ['finalized', 'failed'] as const) {
      const value = await harness({
        observe: async () =>
          terminal === 'finalized'
            ? { observedBlockHeight: '11', observedSlot: 11, status: 'finalized' }
            : {
                observedBlockHeight: '11',
                observedSlot: 11,
                status: 'failed',
                code: 'UNKNOWN_PROGRAM_ERROR',
              },
      });
      await prepareSimulateAndSign(value);
      await value.executor.send(value.workflowId);
      const first = await value.executor.observe(value.workflowId);
      const second = await value.executor.observe(value.workflowId);
      expect(first.orchestration.phase).toBe(terminal);
      expect(second.orchestration.phase).toBe(terminal);
      expect(second.revision).toBe(first.revision);
    }
  });

  it('purges retained terminal signed bytes after the bounded recovery window', async () => {
    const value = await harness({
      observe: async () => ({
        observedBlockHeight: '11',
        observedSlot: 11,
        status: 'finalized',
      }),
    });
    await prepareSimulateAndSign(value);
    await value.executor.send(value.workflowId);
    await value.executor.observe(value.workflowId);
    expect(value.storage.values.size).toBe(1);
    const laterStore = new TransactionWorkflowStore(value.storage, () => NOW_MS + 25 * 60 * 60_000);
    await expect(laterStore.purgeInvalidExpiredOrRetainedTerminal()).resolves.toBe(1);
    expect(value.storage.values.size).toBe(0);
  });

  it('purges obsolete exact-family v1 keys while preserving unrelated storage', async () => {
    const value = await harness();
    value.storage.values.set('desk:transaction-workflow:v1:legacy-signed', {
      signedTransactionBase64: 'sensitive-v1-bytes',
    });
    value.storage.values.set('desk:transaction-workflow:v1:', { keep: true });
    value.storage.values.set('unrelated:setting', { keep: true });
    await expect(value.store.purgeInvalidExpiredOrRetainedTerminal()).resolves.toBe(2);
    expect(value.storage.values.has('desk:transaction-workflow:v1:legacy-signed')).toBe(false);
    expect(value.storage.values.has('desk:transaction-workflow:v1:')).toBe(false);
    expect(value.storage.values.has('unrelated:setting')).toBe(true);
  });

  it('strict store parser rejects a signed-bytes digest mismatch', async () => {
    const value = await harness();
    await prepareSimulateAndSign(value);
    const raw = value.storage.onlyRecord();
    const tampered = structuredClone(raw.value) as TransactionWorkflowRecord;
    const bytes = base64ToBytes(tampered.signedTransactionBase64!);
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
    value.storage.values.set(raw.key, {
      ...tampered,
      signedTransactionBase64: bytesToBase64(bytes),
    });
    await expect(value.store.get(value.workflowId)).rejects.toThrow(
      /signed bytes, digest, or signature differ|could not be decoded/,
    );
  });

  it('rejects an oversized persisted signed base64 payload before parsing bytes', async () => {
    const value = await harness();
    await prepareSimulateAndSign(value);
    const raw = value.storage.onlyRecord();
    value.storage.values.set(raw.key, {
      ...raw.value,
      signedTransactionBase64: 'A'.repeat(16_388),
    });
    await expect(value.store.get(value.workflowId)).rejects.toThrow();
  });

  it('orchestration creation itself binds exact unsigned digest', async () => {
    const value = await harness();
    const digest = await digestTransactionBytes(base64ToBytes(value.command.transactionBase64));
    expect(
      createTransactionOrchestrationState({
        operationId: 'identity:test',
        operation: 'create',
        unsignedTransactionDigest: digest,
        recentBlockhash: value.command.review.recentBlockhash,
        lastValidBlockHeight: '50',
      }).unsignedTransactionDigest,
    ).toBe(digest);
  });
});
