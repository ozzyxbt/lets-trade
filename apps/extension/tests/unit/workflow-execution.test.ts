import {
  base64ToBytes,
  bytesToBase64,
  bytesToHex,
  encodeBase58,
  encodeCanonicalOffer,
  sha256,
} from '@desk/domain';
import {
  buildDeterministicLegacyTransaction,
  buildReviewedDeskCancelOffer,
  buildReviewedDeskCreateOffer,
  createTransactionOrchestrationState,
  digestTransactionBytes,
  reduceTransactionOrchestration,
} from '@desk/solana-client';
import {
  createTrustedSignerRequest,
  TrustedSignerCapabilityRecordSchema,
  type TrustedSignerResult,
} from '@desk/wallet-transport';
import { Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import { describe, expect, it, vi } from 'vitest';

import {
  ReviewedTransactionCommandSchema,
  type ReviewedTransactionCommand,
} from '../../src/bridge/reviewed-signing';
import type { AuthenticatedDocumentBinding } from '../../src/bridge/authenticated-document';
import type { AuthenticatedWalletSessionPrelaunchSnapshot } from '../../src/bridge/authenticated-wallet-session';
import { WalletContextBindingSchema } from '../../src/bridge/wallet-session';
import {
  markTrustedSignerCancelledPendingAck,
  markTrustedSignerConsumedPendingAck,
  TrustedSignerHandoffController,
  type TrustedSignerHandoffRuntime,
  type TrustedSignerHandoffTabApi,
} from '../../src/bridge/trusted-signer-handoff';
import {
  TrustedSignerTerminalOutcomeUnavailableError,
  type TrustedSignerRuntimeCompletedRequest,
  type TrustedSignerRuntimeTerminalRequest,
} from '../../src/bridge/trusted-signer-runtime';
import {
  TransactionWorkflowExecutor,
  type TransactionWorkflowExecutionDependencies,
} from '../../src/transactions/workflow-execution';
import {
  TransactionWorkflowStore,
  createTransactionWorkflowRecord,
  createTransactionWalletPromptPrelaunchClaim,
  parseTransactionWorkflowRecord,
  updateTransactionWorkflowRecord,
  type TransactionWorkflowRecord,
  type TransactionWorkflowStorage,
} from '../../src/transactions/workflow-store';

const key = (byte: number) => new PublicKey(new Uint8Array(32).fill(byte));
const NOW_MS = 1_800_000_000_000;
const commitPromptStarted = async (): Promise<void> => undefined;
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const SIGNER_ORIGIN = 'https://signer.desk.example';
const EXTENSION_ID = 'a'.repeat(32);
const TRUSTED_SIGNER_TAB_ID = 23;
const TRUSTED_SIGNER_CLAIM_ID = 'C'.repeat(43);
const WALLET_CONFIRMATION_ID = '11111111-1111-4111-8111-111111111111';
const SIDE_PANEL_DOCUMENT_ID = 'side-panel-document';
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
  | 'trusted_signer_recovery'
  | 'send'
  | 'observe'
  | 'recovery_observe';

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([field, nested]) => `${JSON.stringify(field)}:${stableJson(nested)}`)
    .join(',')}}`;
}

async function walletPromptClaimDigest(
  workflowBindingDigest: string,
  claim: unknown,
): Promise<string> {
  return bytesToHex(
    await sha256(
      new TextEncoder().encode(
        stableJson(['desk:transaction-wallet-prompt-claim:v2', workflowBindingDigest, claim]),
      ),
    ),
  );
}

class MemoryStorage implements TransactionWorkflowStorage {
  readonly values = new Map<string, unknown>();
  removeError: Error | null = null;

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
    if (this.removeError !== null) throw this.removeError;
    this.values.delete(key);
  }

  onlyRecord(): { key: string; value: Record<string, unknown> } {
    const entry = [...this.values.entries()][0];
    if (!entry) throw new Error('missing record');
    return { key: entry[0], value: entry[1] as Record<string, unknown> };
  }
}

type TrustedSignerIssueInput = Parameters<TrustedSignerHandoffRuntime['issue']>[0];
type TrustedSignerCompletedAckInput = Parameters<
  TrustedSignerHandoffRuntime['acknowledgeCompletedHandoff']
>[0];
type TrustedSignerCancelledAckInput = Parameters<
  TrustedSignerHandoffRuntime['acknowledgeCancelledHandoff']
>[0];

class ExecutorTrustedSignerRuntime implements TrustedSignerHandoffRuntime {
  readonly issueInputs: TrustedSignerIssueInput[] = [];
  readonly completedAckInputs: TrustedSignerCompletedAckInput[] = [];
  readonly cancelledAckInputs: TrustedSignerCancelledAckInput[] = [];
  terminal: TrustedSignerRuntimeTerminalRequest | null = null;
  issueError: Error | null = null;
  completedAckError: Error | null = null;
  cancelledAckError: Error | null = null;

  async issue(
    input: TrustedSignerIssueInput,
  ): Promise<Awaited<ReturnType<TrustedSignerHandoffRuntime['issue']>>> {
    if (this.issueError !== null) throw this.issueError;
    this.issueInputs.push(input);
    return {
      record: TrustedSignerCapabilityRecordSchema.parse({
        version: 1,
        revision: 0,
        phase: 'pending',
        expectedSignerTabId: input.expectedSignerTabId,
        request: input.request,
      }),
      persistedAtMs: input.nowMs,
    };
  }

  #matches(input: Readonly<{ requestId: string; requestDigestHex: string }>): boolean {
    return (
      this.terminal !== null &&
      this.terminal.requestId === input.requestId &&
      this.terminal.requestDigestHex === input.requestDigestHex
    );
  }

  async recoverCompletedForRequest(
    input: Parameters<TrustedSignerHandoffRuntime['recoverCompletedForRequest']>[0],
  ): Promise<TrustedSignerRuntimeCompletedRequest> {
    const terminal = await this.lookupCompletedForRequest(input);
    if (terminal === null) throw new TrustedSignerTerminalOutcomeUnavailableError();
    return terminal;
  }

  async lookupCompletedForRequest(
    input: Parameters<TrustedSignerHandoffRuntime['lookupCompletedForRequest']>[0],
  ): Promise<TrustedSignerRuntimeCompletedRequest | null> {
    if (!this.#matches(input)) return null;
    if (this.terminal?.phase !== 'completed') throw new Error('Terminal request was cancelled');
    return this.terminal;
  }

  async recoverOutcomeForRequest(
    input: Parameters<TrustedSignerHandoffRuntime['recoverOutcomeForRequest']>[0],
  ): Promise<TrustedSignerRuntimeTerminalRequest> {
    const terminal = await this.lookupTerminalForRequest(input);
    if (terminal === null) throw new TrustedSignerTerminalOutcomeUnavailableError();
    return terminal;
  }

  async lookupTerminalForRequest(
    input: Parameters<TrustedSignerHandoffRuntime['lookupTerminalForRequest']>[0],
  ): Promise<TrustedSignerRuntimeTerminalRequest | null> {
    return this.#matches(input) ? this.terminal : null;
  }

  async acknowledgeCompletedHandoff(
    input: TrustedSignerCompletedAckInput,
  ): Promise<TrustedSignerResult> {
    this.completedAckInputs.push(input);
    if (this.completedAckError !== null) throw this.completedAckError;
    this.terminal = null;
    return input.result;
  }

  async acknowledgeCancelledHandoff(input: TrustedSignerCancelledAckInput): Promise<void> {
    this.cancelledAckInputs.push(input);
    if (this.cancelledAckError !== null) throw this.cancelledAckError;
    this.terminal = null;
  }

  complete(result: TrustedSignerResult): void {
    const issued = this.issueInputs.at(-1);
    if (issued === undefined) throw new Error('No trusted signer request was issued');
    this.terminal = {
      capability: issued.request.body.capability,
      claimId: TRUSTED_SIGNER_CLAIM_ID,
      requestId: issued.request.body.requestId,
      requestDigestHex: issued.request.requestDigestHex,
      expectedSignerTabId: issued.expectedSignerTabId,
      request: issued.request,
      phase: 'completed',
      result,
    };
  }

  cancel(reason: 'USER_REJECTED' | 'WALLET_UNAVAILABLE' | 'WALLET_ERROR' = 'USER_REJECTED'): void {
    const issued = this.issueInputs.at(-1);
    if (issued === undefined) throw new Error('No trusted signer request was issued');
    this.terminal = {
      capability: issued.request.body.capability,
      claimId: TRUSTED_SIGNER_CLAIM_ID,
      requestId: issued.request.body.requestId,
      requestDigestHex: issued.request.requestDigestHex,
      expectedSignerTabId: issued.expectedSignerTabId,
      request: issued.request,
      phase: 'cancelled',
      reason,
      cancelledAtMs: NOW_MS,
      promptStartedAtMs: NOW_MS,
    };
  }
}

class ExecutorTrustedSignerTabs implements TrustedSignerHandoffTabApi {
  readonly creates: Array<Readonly<{ url: 'about:blank'; active: false }>> = [];
  readonly updates: Array<Readonly<{ tabId: number; url: string; active: true }>> = [];
  readonly removes: number[] = [];
  failUpdate = false;

  async create(
    properties: Readonly<{ url: 'about:blank'; active: false }>,
  ): Promise<{ id?: number }> {
    this.creates.push(properties);
    return { id: TRUSTED_SIGNER_TAB_ID };
  }

  async update(
    tabId: number,
    properties: Readonly<{ url: string; active: true }>,
  ): Promise<unknown> {
    this.updates.push({ tabId, ...properties });
    if (this.failUpdate) throw new Error('AMBIGUOUS_SIGNER_NAVIGATION');
    return { id: tabId };
  }

  async remove(tabId: number): Promise<void> {
    this.removes.push(tabId);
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

function walletSessionFor(
  command: ReviewedTransactionCommand,
  authenticatedDocument: AuthenticatedDocumentBinding,
  sessionExpiresAtMs = NOW_MS + 15 * 60_000,
): AuthenticatedWalletSessionPrelaunchSnapshot {
  return {
    confirmationId: WALLET_CONFIRMATION_ID,
    revision: 1,
    address: command.address,
    sidePanelDocumentId: SIDE_PANEL_DOCUMENT_ID,
    binding: WalletContextBindingSchema.parse({
      tabId: command.tabId,
      origin: command.origin,
      routeKey: command.routeKey,
      targetMint: command.targetMint,
      chain: command.chain,
    }),
    authenticatedDocument,
    prelaunchVerifiedAtMs: NOW_MS,
    sessionExpiresAtMs,
  };
}

type HarnessOptions = {
  action?: 'create_prep' | 'cancel';
  maxGiveNfts?: number;
  economicActionsEnabled?: boolean | (() => boolean);
  trustedSigner?: boolean;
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
  const authenticatedDocument = options.authenticatedDocument ?? DOCUMENT_A;
  const walletSession = walletSessionFor(
    fixture.command,
    authenticatedDocument,
    now() + 15 * 60_000,
  );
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
  const trustedSignerRuntime = new ExecutorTrustedSignerRuntime();
  const trustedSignerTabs = new ExecutorTrustedSignerTabs();
  const trustedSignerController = new TrustedSignerHandoffController({
    runtime: trustedSignerRuntime,
    tabs: trustedSignerTabs,
    signerOrigin: SIGNER_ORIGIN,
    extensionId: EXTENSION_ID,
    now,
    createCapability: () => 'A'.repeat(43),
  });
  let chainDomainObservations = 0;
  const executor = new TransactionWorkflowExecutor({
    store,
    rpcUrl: 'http://127.0.0.1:8899',
    configuredProgramId: fixture.programId,
    configuredChain: 'solana:localnet',
    now,
    economicActionsEnabled: () =>
      typeof options.economicActionsEnabled === 'function'
        ? options.economicActionsEnabled()
        : (options.economicActionsEnabled ?? true),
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
    ...(options.trustedSigner
      ? {
          trustedSignerHandoff: {
            controller: trustedSignerController,
            signerOrigin: SIGNER_ORIGIN,
            extensionId: EXTENSION_ID,
          } satisfies NonNullable<TransactionWorkflowExecutionDependencies['trustedSignerHandoff']>,
        }
      : {}),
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
      authenticatedDocument,
      lastValidBlockHeight: '50',
      expiresAtMs: now() + 60 * 60_000,
    });
  return {
    ...fixture,
    executor,
    storage,
    store,
    wallet,
    walletSession,
    trustedSignerRuntime,
    trustedSignerTabs,
    trustedSignerController,
    getChainDomainObservations: () => chainDomainObservations,
    workflowId,
    prepare,
  };
}

async function prepareAndSimulate(value: Awaited<ReturnType<typeof harness>>) {
  await value.prepare();
  return value.executor.simulate(value.workflowId);
}

async function prepareSimulateAndSign(value: Awaited<ReturnType<typeof harness>>) {
  await prepareAndSimulate(value);
  return value.executor.sign(value.workflowId, value.walletSession);
}

function signReviewedTransaction(command: ReviewedTransactionCommand, maker: Keypair): string {
  const transaction = VersionedTransaction.deserialize(base64ToBytes(command.transactionBase64));
  transaction.sign([maker]);
  return bytesToBase64(transaction.serialize());
}

async function persistIssuedTrustedSignerHandoff(
  value: Awaited<ReturnType<typeof harness>>,
): Promise<TransactionWorkflowRecord> {
  const simulated = await prepareAndSimulate(value);
  const requestId = '7de4ba54-d1c8-4df3-9e3d-6b3047160f72';
  const claimed = await updateTransactionWorkflowRecord(
    simulated,
    {
      walletPromptClaim: createTransactionWalletPromptPrelaunchClaim({
        record: simulated,
        requestId,
        requestedAtMs: NOW_MS,
        walletSession: value.walletSession,
      }),
    },
    NOW_MS,
  );
  await value.store.replace(simulated, claimed);
  const issued = await updateTransactionWorkflowRecord(
    claimed,
    {
      trustedSignerHandoff: {
        version: 1,
        phase: 'issued',
        requestId,
        requestDigestHex: 'ab'.repeat(32),
        operation: 'signTransaction',
        expectedAddress: value.command.address,
        payloadDigestHex: claimed.orchestration.unsignedTransactionDigest,
        expectedSignerTabId: TRUSTED_SIGNER_TAB_ID,
        issuedAtMs: NOW_MS,
        expiresAtMs: NOW_MS + 60_000,
        recoveryExpiresAtMs: claimed.expiresAtMs,
      },
    },
    NOW_MS,
  );
  await value.store.replace(claimed, issued);
  return issued;
}

async function cloneTransactionTrustedSignerLaunch(input: {
  value: Awaited<ReturnType<typeof harness>>;
  source: TransactionWorkflowRecord;
  workflowId: string;
  requestId: string;
  requestDigestHex: string;
}): Promise<TransactionWorkflowRecord> {
  const created = await createTransactionWorkflowRecord({
    workflowId: input.workflowId,
    reviewedTransaction: input.source.reviewedTransaction,
    authenticatedDocument: input.source.authenticatedDocument,
    orchestration: { ...input.source.orchestration, operationId: input.workflowId },
    expiresAtMs: input.source.expiresAtMs,
    nowMs: NOW_MS,
  });
  await input.value.store.create(created);
  const claimed = await updateTransactionWorkflowRecord(
    created,
    {
      walletPromptClaim: createTransactionWalletPromptPrelaunchClaim({
        record: created,
        requestId: input.requestId,
        requestedAtMs: NOW_MS,
        walletSession: input.value.walletSession,
      }),
    },
    NOW_MS,
  );
  await input.value.store.replace(created, claimed);
  const sourceHandoff = input.source.trustedSignerHandoff;
  if (sourceHandoff?.phase !== 'launch_attempted') throw new Error('source launch missing');
  const issued = await updateTransactionWorkflowRecord(
    claimed,
    {
      trustedSignerHandoff: {
        version: sourceHandoff.version,
        phase: 'issued',
        requestId: input.requestId,
        requestDigestHex: input.requestDigestHex,
        operation: sourceHandoff.operation,
        expectedAddress: sourceHandoff.expectedAddress,
        payloadDigestHex: sourceHandoff.payloadDigestHex,
        expectedSignerTabId: sourceHandoff.expectedSignerTabId,
        issuedAtMs: sourceHandoff.issuedAtMs,
        expiresAtMs: sourceHandoff.expiresAtMs,
        recoveryExpiresAtMs: sourceHandoff.recoveryExpiresAtMs,
      },
    },
    NOW_MS,
  );
  await input.value.store.replace(claimed, issued);
  const launched = await updateTransactionWorkflowRecord(
    issued,
    {
      trustedSignerHandoff: {
        ...sourceHandoff,
        requestId: input.requestId,
        requestDigestHex: input.requestDigestHex,
      },
    },
    NOW_MS,
  );
  await input.value.store.replace(issued, launched);
  return launched;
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

  it('requires an exact authenticated wallet session only when creating a new prompt', async () => {
    const value = await harness({ trustedSigner: true });
    await prepareAndSimulate(value);

    await expect(value.executor.sign(value.workflowId)).rejects.toThrow(
      /authenticated wallet session is required before prompting/i,
    );
    await expect(value.store.get(value.workflowId)).resolves.toMatchObject({
      walletPromptClaim: null,
      trustedSignerHandoff: null,
      orchestration: { phase: 'awaiting_signature' },
    });
    expect(value.trustedSignerRuntime.issueInputs).toHaveLength(0);
    expect(value.trustedSignerTabs.creates).toHaveLength(0);
    expect(value.wallet).not.toHaveBeenCalled();
  });

  it.each([
    [
      'address',
      (session: AuthenticatedWalletSessionPrelaunchSnapshot) => ({
        ...session,
        address: key(91).toBase58(),
      }),
    ],
    [
      'tab',
      (session: AuthenticatedWalletSessionPrelaunchSnapshot) => ({
        ...session,
        binding: { ...session.binding, tabId: session.binding.tabId + 1 },
      }),
    ],
    [
      'origin',
      (session: AuthenticatedWalletSessionPrelaunchSnapshot) => ({
        ...session,
        binding: {
          ...session.binding,
          origin: 'https://phygitals.com' as const,
          routeKey: 'https://phygitals.com/card/example',
        },
      }),
    ],
    [
      'route',
      (session: AuthenticatedWalletSessionPrelaunchSnapshot) => ({
        ...session,
        binding: { ...session.binding, routeKey: `${session.binding.routeKey}?changed=1` },
      }),
    ],
    [
      'mint',
      (session: AuthenticatedWalletSessionPrelaunchSnapshot) => ({
        ...session,
        binding: { ...session.binding, targetMint: key(92).toBase58() },
      }),
    ],
    [
      'chain',
      (session: AuthenticatedWalletSessionPrelaunchSnapshot) => ({
        ...session,
        binding: { ...session.binding, chain: 'solana:devnet' as const },
      }),
    ],
    [
      'marketplace document',
      (session: AuthenticatedWalletSessionPrelaunchSnapshot) => ({
        ...session,
        authenticatedDocument: DOCUMENT_B,
      }),
    ],
    [
      'revision',
      (session: AuthenticatedWalletSessionPrelaunchSnapshot) => ({ ...session, revision: 2 }),
    ],
    [
      'inclusive expiry',
      (session: AuthenticatedWalletSessionPrelaunchSnapshot) => ({
        ...session,
        sessionExpiresAtMs: NOW_MS,
      }),
    ],
  ])(
    'rejects a %s-mismatched wallet session before persisting a prompt claim',
    async (_label, mutate) => {
      const value = await harness({ trustedSigner: true });
      await prepareAndSimulate(value);

      await expect(
        value.executor.sign(value.workflowId, mutate(value.walletSession) as never),
      ).rejects.toThrow(/exact-bound authenticated wallet session/i);
      await expect(value.store.get(value.workflowId)).resolves.toMatchObject({
        walletPromptClaim: null,
        trustedSignerHandoff: null,
      });
      expect(value.trustedSignerRuntime.issueInputs).toHaveLength(0);
      expect(value.wallet).not.toHaveBeenCalled();
    },
  );

  it('persists a detached minimal session reference and rejects legacy or tampered claims', async () => {
    const value = await harness();
    const simulated = await prepareAndSimulate(value);
    const mutableSession = structuredClone(value.walletSession);
    const claim = createTransactionWalletPromptPrelaunchClaim({
      record: simulated,
      requestId: '7de4ba54-d1c8-4df3-9e3d-6b3047160f72',
      requestedAtMs: NOW_MS,
      walletSession: mutableSession,
    });
    expect(claim.walletSession).toStrictEqual({
      confirmationId: WALLET_CONFIRMATION_ID,
      revision: 1,
      sidePanelDocumentId: SIDE_PANEL_DOCUMENT_ID,
      prelaunchVerifiedAtMs: value.walletSession.prelaunchVerifiedAtMs,
      sessionExpiresAtMs: value.walletSession.sessionExpiresAtMs,
    });
    expect(JSON.stringify(claim.walletSession)).not.toContain(value.command.address);
    expect(JSON.stringify(claim.walletSession)).not.toContain(value.command.routeKey);

    Reflect.set(mutableSession, 'confirmationId', '22222222-2222-4222-8222-222222222222');
    Reflect.set(mutableSession.binding, 'routeKey', `${value.command.routeKey}?mutated=1`);
    expect(claim.walletSession).toMatchObject({
      confirmationId: WALLET_CONFIRMATION_ID,
      sessionExpiresAtMs: value.walletSession.sessionExpiresAtMs,
    });

    await expect(
      updateTransactionWorkflowRecord(
        simulated,
        {
          walletPromptClaim: {
            generation: simulated.orchestration.generation,
            requestId: claim.requestId,
            requestedAtMs: NOW_MS,
          } as never,
        },
        NOW_MS,
      ),
    ).rejects.toThrow();

    const claimed = await updateTransactionWorkflowRecord(
      simulated,
      { walletPromptClaim: claim },
      NOW_MS,
    );
    await value.store.replace(simulated, claimed);
    const raw = value.storage.onlyRecord();
    const prelaunchRollback = structuredClone(raw.value);
    const rollbackClaim = prelaunchRollback.walletPromptClaim as Record<string, unknown>;
    rollbackClaim.walletSession = {
      ...(rollbackClaim.walletSession as Record<string, unknown>),
      prelaunchVerifiedAtMs: NOW_MS + 1,
    };
    prelaunchRollback.walletPromptClaimBindingDigest = await walletPromptClaimDigest(
      String(prelaunchRollback.bindingDigest),
      rollbackClaim,
    );
    await expect(parseTransactionWorkflowRecord(prelaunchRollback, NOW_MS + 1)).rejects.toThrow(
      /outside its verified session lifetime/i,
    );

    const missingReference = structuredClone(raw.value);
    delete (missingReference.walletPromptClaim as Record<string, unknown>).walletSession;
    await expect(parseTransactionWorkflowRecord(missingReference, NOW_MS)).rejects.toThrow();

    const tamperedReference = structuredClone(raw.value);
    const rawClaim = tamperedReference.walletPromptClaim as Record<string, unknown>;
    rawClaim.walletSession = {
      ...(rawClaim.walletSession as Record<string, unknown>),
      confirmationId: '22222222-2222-4222-8222-222222222222',
    };
    await expect(parseTransactionWorkflowRecord(tamperedReference, NOW_MS)).rejects.toThrow(
      /prompt binding was tampered/i,
    );

    const replacementClaim = createTransactionWalletPromptPrelaunchClaim({
      record: claimed,
      requestId: claim.requestId,
      requestedAtMs: NOW_MS,
      walletSession: {
        ...value.walletSession,
        confirmationId: '22222222-2222-4222-8222-222222222222',
      },
    });
    const replacement = await updateTransactionWorkflowRecord(
      claimed,
      { walletPromptClaim: replacementClaim },
      NOW_MS,
    );
    await expect(value.store.replace(claimed, replacement)).rejects.toThrow(
      /claim identity cannot be replaced/i,
    );
  });

  it('rejects a workflow update whose clock precedes the current durable revision', async () => {
    const value = await harness();
    const simulated = await prepareAndSimulate(value);
    const advanced = await updateTransactionWorkflowRecord(simulated, {}, NOW_MS + 2);

    await expect(updateTransactionWorkflowRecord(advanced, {}, NOW_MS + 1)).rejects.toThrow(
      /clock moved backwards/i,
    );
  });

  it('captures the supplied session before queued workflow awaits can observe caller mutation', async () => {
    const value = await harness({ trustedSigner: true });
    await prepareAndSimulate(value);
    const mutableSession = structuredClone(value.walletSession);

    const signing = value.executor.sign(value.workflowId, mutableSession);
    Reflect.set(mutableSession, 'confirmationId', '22222222-2222-4222-8222-222222222222');
    Reflect.set(mutableSession.binding, 'routeKey', `${value.command.routeKey}?mutated=1`);
    const launched = await signing;

    expect(launched.walletPromptClaim?.walletSession).toStrictEqual({
      confirmationId: WALLET_CONFIRMATION_ID,
      revision: 1,
      sidePanelDocumentId: SIDE_PANEL_DOCUMENT_ID,
      prelaunchVerifiedAtMs: value.walletSession.prelaunchVerifiedAtMs,
      sessionExpiresAtMs: value.walletSession.sessionExpiresAtMs,
    });
  });

  it('rejects signer issue and launch timestamps at the inclusive session expiry', async () => {
    const sessionExpiresAtMs = NOW_MS + 30_000;

    const atIssue = await harness();
    const issueSimulated = await prepareAndSimulate(atIssue);
    const issueClaim = createTransactionWalletPromptPrelaunchClaim({
      record: issueSimulated,
      requestId: '7de4ba54-d1c8-4df3-9e3d-6b3047160f72',
      requestedAtMs: NOW_MS,
      walletSession: { ...atIssue.walletSession, sessionExpiresAtMs },
    });
    const issueClaimed = await updateTransactionWorkflowRecord(
      issueSimulated,
      { walletPromptClaim: issueClaim },
      NOW_MS,
    );
    await expect(
      updateTransactionWorkflowRecord(
        issueClaimed,
        {
          trustedSignerHandoff: {
            version: 1,
            phase: 'issued',
            requestId: issueClaim.requestId,
            requestDigestHex: 'ab'.repeat(32),
            operation: 'signTransaction',
            expectedAddress: atIssue.command.address,
            payloadDigestHex: issueClaimed.orchestration.unsignedTransactionDigest,
            expectedSignerTabId: TRUSTED_SIGNER_TAB_ID,
            issuedAtMs: sessionExpiresAtMs,
            expiresAtMs: sessionExpiresAtMs + 60_000,
            recoveryExpiresAtMs: issueClaimed.expiresAtMs,
          },
        },
        sessionExpiresAtMs,
      ),
    ).rejects.toThrow(/handoff is invalid|outside request validity/i);

    const atLaunch = await harness();
    const launchSimulated = await prepareAndSimulate(atLaunch);
    const launchClaim = createTransactionWalletPromptPrelaunchClaim({
      record: launchSimulated,
      requestId: '8de4ba54-d1c8-4df3-9e3d-6b3047160f73',
      requestedAtMs: NOW_MS,
      walletSession: { ...atLaunch.walletSession, sessionExpiresAtMs },
    });
    const launchClaimed = await updateTransactionWorkflowRecord(
      launchSimulated,
      { walletPromptClaim: launchClaim },
      NOW_MS,
    );
    const issuedCorrelation = {
      version: 1 as const,
      phase: 'issued' as const,
      requestId: launchClaim.requestId,
      requestDigestHex: 'cd'.repeat(32),
      operation: 'signTransaction' as const,
      expectedAddress: atLaunch.command.address,
      payloadDigestHex: launchClaimed.orchestration.unsignedTransactionDigest,
      expectedSignerTabId: TRUSTED_SIGNER_TAB_ID,
      issuedAtMs: NOW_MS + 1,
      expiresAtMs: sessionExpiresAtMs,
      recoveryExpiresAtMs: launchClaimed.expiresAtMs,
    };
    const issued = await updateTransactionWorkflowRecord(
      launchClaimed,
      { trustedSignerHandoff: issuedCorrelation },
      NOW_MS + 1,
    );
    await expect(
      updateTransactionWorkflowRecord(
        issued,
        {
          trustedSignerHandoff: {
            ...issuedCorrelation,
            phase: 'launch_attempted',
            launchAttemptedAtMs: sessionExpiresAtMs,
          },
        },
        sessionExpiresAtMs,
      ),
    ).rejects.toThrow(/handoff is invalid|outside request validity/i);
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
    await expect(value.executor.sign(value.workflowId, value.walletSession)).rejects.toThrow();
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
      value.executor.sign(value.workflowId, value.walletSession),
      value.executor.sign(value.workflowId, value.walletSession),
    ]);
    expect(value.wallet).toHaveBeenCalledTimes(1);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect((await value.store.get(value.workflowId))?.orchestration.phase).toBe('awaiting_send');
  });

  it('launches the trusted signer once, then explicitly pulls, validates, persists, and ACKs', async () => {
    let economicActionsEnabled = true;
    const phases: ExecutionPhase[] = [];
    const value = await harness({
      trustedSigner: true,
      economicActionsEnabled: () => economicActionsEnabled,
      context: async (phase) => {
        phases.push(phase);
      },
    });
    await prepareAndSimulate(value);

    const launched = await value.executor.sign(value.workflowId, value.walletSession);
    expect(launched).toMatchObject({
      orchestration: { phase: 'awaiting_signature' },
      walletPromptClaim: expect.any(Object),
      trustedSignerHandoff: { phase: 'launch_attempted' },
      signedTransactionBase64: null,
    });
    expect(value.wallet).not.toHaveBeenCalled();
    expect(value.trustedSignerRuntime.issueInputs).toHaveLength(1);
    expect(value.trustedSignerTabs.creates).toEqual([{ url: 'about:blank', active: false }]);
    expect(value.trustedSignerTabs.updates).toHaveLength(1);
    expect(JSON.stringify(launched)).not.toMatch(/capability|claimId/);

    const signedTransactionBase64 = signReviewedTransaction(value.command, value.maker);
    value.trustedSignerRuntime.complete({
      operation: 'signTransaction',
      address: value.command.address,
      signedTransactionBase64,
    });
    // Pull recovery and receipt cleanup remain available after the new-prompt
    // economic gate flips off; they cannot prompt or send.
    economicActionsEnabled = false;
    const recovered = await value.executor.sign(value.workflowId);

    expect(recovered).toMatchObject({
      orchestration: { phase: 'awaiting_send' },
      walletPromptClaim: null,
      trustedSignerHandoff: null,
      signedTransactionBase64,
    });
    expect(value.trustedSignerRuntime.completedAckInputs).toHaveLength(1);
    expect(value.trustedSignerRuntime.terminal).toBeNull();
    expect(value.trustedSignerTabs.updates).toHaveLength(1);
    expect(value.wallet).not.toHaveBeenCalled();
    expect(phases.filter((phase) => phase === 'trusted_signer_recovery')).toHaveLength(2);
  });

  it.each([
    ['outer issuance write', 'outer_write', 'rollback'],
    ['outer issuance write', 'outer_write', 'inclusive expiry'],
    ['outer issuance post-write receipt', 'outer_postwrite', 'rollback'],
    ['outer issuance post-write receipt', 'outer_postwrite', 'inclusive expiry'],
    ['launch-marker write', 'marker_write', 'rollback'],
    ['launch-marker write', 'marker_write', 'inclusive expiry'],
    ['launch-marker post-write receipt', 'marker_postwrite', 'rollback'],
    ['launch-marker post-write receipt', 'marker_postwrite', 'inclusive expiry'],
    ['final launch authorization', 'authorization', 'rollback'],
    ['final launch authorization', 'authorization', 'inclusive expiry'],
  ] as const)('rejects transaction signer %s on %s (%s)', async (_label, stage, fault) => {
    let stableNowMs = NOW_MS;
    let oneShotNowMs: number | null = null;
    const now = () => {
      if (oneShotNowMs === null) return stableNowMs;
      const sampled = oneShotNowMs;
      oneShotNowMs = null;
      return sampled;
    };
    const value = await harness({ trustedSigner: true, now });
    await prepareAndSimulate(value);

    const realStart = value.trustedSignerController.start.bind(value.trustedSignerController);
    vi.spyOn(value.trustedSignerController, 'start').mockImplementation((input) =>
      realStart({
        ...input,
        persistOuterCorrelation: async (correlation, bounds) => {
          if (stage !== 'outer_write') {
            return input.persistOuterCorrelation(correlation, bounds);
          }
          stableNowMs = fault === 'rollback' ? bounds.notBeforeMs - 1 : bounds.expiresAtMs;
          try {
            return await input.persistOuterCorrelation(correlation, bounds);
          } finally {
            stableNowMs = NOW_MS;
          }
        },
        persistLaunchAttempted: async (correlation, bounds) => {
          if (stage !== 'marker_write') {
            return input.persistLaunchAttempted(correlation, bounds);
          }
          stableNowMs = fault === 'rollback' ? bounds.notBeforeMs - 1 : bounds.expiresAtMs;
          try {
            return await input.persistLaunchAttempted(correlation, bounds);
          } finally {
            stableNowMs = NOW_MS;
          }
        },
        assertBeforeLaunch: async (correlation, request, bounds) => {
          if (stage !== 'authorization') {
            return input.assertBeforeLaunch(correlation, request, bounds);
          }
          stableNowMs = fault === 'rollback' ? bounds.notBeforeMs - 1 : bounds.expiresAtMs;
          try {
            return await input.assertBeforeLaunch(correlation, request, bounds);
          } finally {
            stableNowMs = NOW_MS;
          }
        },
      }),
    );

    const realReplace = value.store.replace.bind(value.store);
    let postWriteFaultInjected = false;
    vi.spyOn(value.store, 'replace').mockImplementation(async (expected, next) => {
      await realReplace(expected, next);
      const phase = next.trustedSignerHandoff?.phase;
      const targetsStage =
        (stage === 'outer_postwrite' && phase === 'issued') ||
        (stage === 'marker_postwrite' && phase === 'launch_attempted');
      if (targetsStage && !postWriteFaultInjected) {
        postWriteFaultInjected = true;
        oneShotNowMs =
          fault === 'rollback' ? next.updatedAtMs - 1 : next.trustedSignerHandoff!.expiresAtMs;
      }
    });

    await expect(value.executor.sign(value.workflowId, value.walletSession)).rejects.toThrow(
      /clock|expired|bounds/i,
    );
    expect(value.trustedSignerTabs.updates).toEqual([]);
    expect(value.trustedSignerTabs.removes).toEqual([TRUSTED_SIGNER_TAB_ID]);
    await expect(value.store.get(value.workflowId)).resolves.toMatchObject(
      stage === 'marker_postwrite' || stage === 'authorization'
        ? {
            walletPromptClaim: expect.any(Object),
            trustedSignerHandoff: { phase: 'launch_attempted' },
          }
        : { walletPromptClaim: null, trustedSignerHandoff: null },
    );
  });

  it('recovers an already-launched signer result without a live wallet session snapshot', async () => {
    let nowMs = NOW_MS;
    const value = await harness({ trustedSigner: true, now: () => nowMs });
    await prepareAndSimulate(value);
    const launched = await value.executor.sign(value.workflowId, {
      ...value.walletSession,
      sessionExpiresAtMs: NOW_MS + 1,
    });
    const issuedRequest = value.trustedSignerRuntime.issueInputs.at(-1)?.request;
    expect(issuedRequest?.body.expiresAtMs).toBe(NOW_MS + 1);
    expect(issuedRequest?.body.recoveryExpiresAtMs).toBe(launched.expiresAtMs);
    value.trustedSignerRuntime.complete({
      operation: 'signTransaction',
      address: value.command.address,
      signedTransactionBase64: signReviewedTransaction(value.command, value.maker),
    });

    nowMs = NOW_MS + 2;
    await expect(value.executor.sign(value.workflowId)).resolves.toMatchObject({
      orchestration: { phase: 'awaiting_send' },
      walletPromptClaim: null,
      trustedSignerHandoff: null,
    });
  });

  it('authorizes provider-time transaction prompts only after fresh exact workflow checks', async () => {
    let economicActionsEnabled = true;
    let disableDuringActionCheck = false;
    let blockHeight = '10';
    const actionChecks: string[] = [];
    const value = await harness({
      trustedSigner: true,
      economicActionsEnabled: () => economicActionsEnabled,
      blockHeight: () => blockHeight,
      actionState: async (phase, minContextSlot) => {
        actionChecks.push(phase);
        if (disableDuringActionCheck) economicActionsEnabled = false;
        return { observedSlot: minContextSlot };
      },
    });
    await prepareAndSimulate(value);
    const launched = await value.executor.sign(value.workflowId, value.walletSession);
    const request = value.trustedSignerRuntime.issueInputs.at(-1)?.request;
    const correlation = launched.trustedSignerHandoff;
    if (request === undefined || correlation?.phase !== 'launch_attempted') {
      throw new Error('trusted signer launch fixture missing');
    }
    const beforeActionChecks = actionChecks.length;
    const finalBrowserContext = vi.fn(async () => undefined);
    const claimWalletSessionUse = vi.fn(async () => undefined);

    await expect(
      value.executor.authorizeTrustedSignerPromptStart({
        requestId: correlation.requestId,
        requestDigestHex: correlation.requestDigestHex,
        request,
        providerTimeMs: correlation.launchAttemptedAtMs,
        commitPromptStarted,
        claimWalletSessionUse,
        assertFinalBrowserContext: finalBrowserContext,
      }),
    ).resolves.toBeUndefined();
    expect(actionChecks.slice(beforeActionChecks)).toEqual(['wallet_prompt']);
    expect(finalBrowserContext).toHaveBeenCalledWith({
      workflowId: value.workflowId,
      reviewedTransaction: value.command,
      authenticatedDocument: DOCUMENT_A,
      expectedSignerTabId: TRUSTED_SIGNER_TAB_ID,
      walletSession: value.walletSession,
    });
    expect(finalBrowserContext).toHaveBeenCalledTimes(2);
    expect(claimWalletSessionUse).toHaveBeenCalledWith({
      workflowId: value.workflowId,
      reviewedTransaction: value.command,
      authenticatedDocument: DOCUMENT_A,
      expectedSignerTabId: TRUSTED_SIGNER_TAB_ID,
      walletSession: value.walletSession,
    });

    claimWalletSessionUse.mockClear();
    finalBrowserContext.mockClear();
    await expect(
      value.executor.authorizeTrustedSignerPromptStart({
        requestId: correlation.requestId,
        requestDigestHex: correlation.requestDigestHex,
        request,
        providerTimeMs: correlation.launchAttemptedAtMs - 1,
        commitPromptStarted,
        claimWalletSessionUse,
        assertFinalBrowserContext: finalBrowserContext,
      }),
    ).rejects.toThrow(/provider-time clock is outside the exact launched request/i);
    expect(claimWalletSessionUse).not.toHaveBeenCalled();
    expect(finalBrowserContext).not.toHaveBeenCalled();

    economicActionsEnabled = false;
    finalBrowserContext.mockClear();
    await expect(
      value.executor.authorizeTrustedSignerPromptStart({
        requestId: correlation.requestId,
        requestDigestHex: correlation.requestDigestHex,
        request,
        providerTimeMs: correlation.launchAttemptedAtMs,
        commitPromptStarted,
        claimWalletSessionUse,
        assertFinalBrowserContext: finalBrowserContext,
      }),
    ).rejects.toThrow(/economic actions remain disabled/i);
    expect(finalBrowserContext).not.toHaveBeenCalled();

    economicActionsEnabled = true;
    disableDuringActionCheck = true;
    await expect(
      value.executor.authorizeTrustedSignerPromptStart({
        requestId: correlation.requestId,
        requestDigestHex: correlation.requestDigestHex,
        request,
        providerTimeMs: correlation.launchAttemptedAtMs,
        commitPromptStarted,
        claimWalletSessionUse,
        assertFinalBrowserContext: finalBrowserContext,
      }),
    ).rejects.toThrow(/economic actions remain disabled/i);
    expect(finalBrowserContext).not.toHaveBeenCalled();
    disableDuringActionCheck = false;

    economicActionsEnabled = true;
    blockHeight = '51';
    await expect(
      value.executor.authorizeTrustedSignerPromptStart({
        requestId: correlation.requestId,
        requestDigestHex: correlation.requestDigestHex,
        request,
        providerTimeMs: correlation.launchAttemptedAtMs,
        commitPromptStarted,
        claimWalletSessionUse,
        assertFinalBrowserContext: finalBrowserContext,
      }),
    ).rejects.toThrow(/expired before provider-time wallet authorization/i);
    expect(finalBrowserContext).not.toHaveBeenCalled();
    await expect(value.store.get(value.workflowId)).resolves.toMatchObject({
      trustedSignerHandoff: { phase: 'launch_attempted' },
      orchestration: { phase: 'awaiting_signature' },
    });

    const connectRequest = await createTrustedSignerRequest({
      protocol: request.body.protocol,
      version: request.body.version,
      requestId: request.body.requestId,
      capability: request.body.capability,
      issuedAtMs: request.body.issuedAtMs,
      expiresAtMs: request.body.expiresAtMs,
      recoveryExpiresAtMs: request.body.expiresAtMs,
      context: request.body.context,
      operation: 'connect',
      expectedAddress: null,
      reviewAction: 'wallet_discovery',
    });
    economicActionsEnabled = true;
    blockHeight = '10';
    await expect(
      value.executor.authorizeTrustedSignerPromptStart({
        requestId: correlation.requestId,
        requestDigestHex: correlation.requestDigestHex,
        request: connectRequest,
        providerTimeMs: correlation.launchAttemptedAtMs,
        commitPromptStarted,
        claimWalletSessionUse,
        assertFinalBrowserContext: finalBrowserContext,
      }),
    ).rejects.toThrow(/differs/i);
    expect(finalBrowserContext).not.toHaveBeenCalled();
  });

  it('rejects zero, wrong-phase, partial, and multiple transaction launch identities', async () => {
    const zero = await harness();
    await expect(
      zero.store.findExactTrustedSignerLaunch(
        '2be8069c-6a1d-42b8-bc5d-03c02cdff076',
        '00'.repeat(32),
      ),
    ).rejects.toThrow(/exactly one/);

    const wrongPhase = await harness();
    const issued = await persistIssuedTrustedSignerHandoff(wrongPhase);
    await expect(
      wrongPhase.store.findExactTrustedSignerLaunch(
        issued.trustedSignerHandoff!.requestId,
        issued.trustedSignerHandoff!.requestDigestHex,
      ),
    ).rejects.toThrow(/not bound to an exact launched/i);

    const partial = await harness({ trustedSigner: true });
    await prepareAndSimulate(partial);
    const partialLaunch = await partial.executor.sign(partial.workflowId, partial.walletSession);
    const partialCorrelation = partialLaunch.trustedSignerHandoff;
    if (partialCorrelation?.phase !== 'launch_attempted') throw new Error('launch missing');
    await cloneTransactionTrustedSignerLaunch({
      value: partial,
      source: partialLaunch,
      workflowId: 'create:partial-collision',
      requestId: 'fbb4c6e1-2791-4ebd-9f1e-5154114d20a9',
      requestDigestHex: partialCorrelation.requestDigestHex,
    });
    await expect(
      partial.store.findExactTrustedSignerLaunch(
        partialCorrelation.requestId,
        partialCorrelation.requestDigestHex,
      ),
    ).rejects.toThrow(/partially collide/i);

    const multiple = await harness({ trustedSigner: true });
    await prepareAndSimulate(multiple);
    const multipleLaunch = await multiple.executor.sign(
      multiple.workflowId,
      multiple.walletSession,
    );
    const multipleCorrelation = multipleLaunch.trustedSignerHandoff;
    if (multipleCorrelation?.phase !== 'launch_attempted') throw new Error('launch missing');
    await cloneTransactionTrustedSignerLaunch({
      value: multiple,
      source: multipleLaunch,
      workflowId: 'create:multiple-collision',
      requestId: multipleCorrelation.requestId,
      requestDigestHex: multipleCorrelation.requestDigestHex,
    });
    await expect(
      multiple.store.findExactTrustedSignerLaunch(
        multipleCorrelation.requestId,
        multipleCorrelation.requestDigestHex,
      ),
    ).rejects.toThrow(/exactly one/i);
  });

  it('orders the irreversible wallet-session claim between exact outer CAS checks and final browser proof', async () => {
    const value = await harness({ trustedSigner: true });
    await prepareAndSimulate(value);
    const launched = await value.executor.sign(value.workflowId, value.walletSession);
    const request = value.trustedSignerRuntime.issueInputs.at(-1)?.request;
    const correlation = launched.trustedSignerHandoff;
    if (request === undefined || correlation?.phase !== 'launch_attempted') {
      throw new Error('trusted signer launch fixture missing');
    }

    const events: string[] = [];
    const assertUnchanged = value.store.assertUnchanged.bind(value.store);
    vi.spyOn(value.store, 'assertUnchanged').mockImplementation(async (record) => {
      events.push('cas');
      return assertUnchanged(record);
    });
    const claimWalletSessionUse = vi.fn(async (context) => {
      events.push('claim');
      expect(context.walletSession).toStrictEqual(value.walletSession);
      expect(Object.isFrozen(context)).toBe(true);
      expect(Object.isFrozen(context.walletSession)).toBe(true);
      expect(Object.isFrozen(context.walletSession.binding)).toBe(true);
      expect(Object.isFrozen(context.walletSession.authenticatedDocument)).toBe(true);
    });
    const assertFinalBrowserContext = vi.fn(async (context) => {
      events.push('browser');
      expect(context.walletSession).toStrictEqual(value.walletSession);
    });
    const commitPromptStarted = vi.fn(async () => {
      events.push('capability-commit');
    });

    await value.executor.authorizeTrustedSignerPromptStart({
      requestId: correlation.requestId,
      requestDigestHex: correlation.requestDigestHex,
      request,
      providerTimeMs: correlation.launchAttemptedAtMs,
      commitPromptStarted,
      claimWalletSessionUse,
      assertFinalBrowserContext,
    });

    expect(events).toEqual([
      'cas',
      'cas',
      'claim',
      'cas',
      'browser',
      'capability-commit',
      'browser',
    ]);
    expect(claimWalletSessionUse).toHaveBeenCalledOnce();
    expect(assertFinalBrowserContext).toHaveBeenCalledTimes(2);
    expect(commitPromptStarted).toHaveBeenCalledOnce();
  });

  it('rejects when the post-commit transaction browser proof fails after one capability commit', async () => {
    const value = await harness({ trustedSigner: true });
    await prepareAndSimulate(value);
    const launched = await value.executor.sign(value.workflowId, value.walletSession);
    const request = value.trustedSignerRuntime.issueInputs.at(-1)?.request;
    const correlation = launched.trustedSignerHandoff;
    if (request === undefined || correlation?.phase !== 'launch_attempted') {
      throw new Error('trusted signer launch fixture missing');
    }

    const events: string[] = [];
    let browserProofCount = 0;
    const assertFinalBrowserContext = vi.fn(async () => {
      browserProofCount += 1;
      events.push(`browser-${browserProofCount}`);
      if (browserProofCount === 2) throw new Error('POST_COMMIT_BROWSER_CHANGED');
    });
    const commitPromptStarted = vi.fn(async () => {
      events.push('capability-commit');
    });

    await expect(
      value.executor.authorizeTrustedSignerPromptStart({
        requestId: correlation.requestId,
        requestDigestHex: correlation.requestDigestHex,
        request,
        providerTimeMs: correlation.launchAttemptedAtMs,
        commitPromptStarted,
        claimWalletSessionUse: async () => undefined,
        assertFinalBrowserContext,
      }),
    ).rejects.toThrow(/POST_COMMIT_BROWSER_CHANGED/);
    expect(events).toEqual(['browser-1', 'capability-commit', 'browser-2']);
    expect(assertFinalBrowserContext).toHaveBeenCalledTimes(2);
    expect(commitPromptStarted).toHaveBeenCalledOnce();
  });

  it('keeps transaction recovery queued until the capability commit releases the outer lock', async () => {
    const value = await harness({ trustedSigner: true });
    await prepareAndSimulate(value);
    const launched = await value.executor.sign(value.workflowId, value.walletSession);
    const request = value.trustedSignerRuntime.issueInputs.at(-1)?.request;
    const correlation = launched.trustedSignerHandoff;
    if (request === undefined || correlation?.phase !== 'launch_attempted') {
      throw new Error('trusted signer launch fixture missing');
    }

    let signalCommitEntered!: () => void;
    const commitEntered = new Promise<void>((resolve) => {
      signalCommitEntered = resolve;
    });
    let releaseCommit!: () => void;
    const commitRelease = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    const authorization = value.executor.authorizeTrustedSignerPromptStart({
      requestId: correlation.requestId,
      requestDigestHex: correlation.requestDigestHex,
      request,
      providerTimeMs: correlation.launchAttemptedAtMs,
      claimWalletSessionUse: async () => undefined,
      assertFinalBrowserContext: async () => undefined,
      commitPromptStarted: async () => {
        signalCommitEntered();
        await commitRelease;
      },
    });
    await commitEntered;

    let recoverySettled = false;
    const recovery = value.executor.acknowledgeInterruptedWalletPrompt(value.workflowId);
    void recovery.then(
      () => {
        recoverySettled = true;
      },
      () => {
        recoverySettled = true;
      },
    );
    await Promise.resolve();
    expect(recoverySettled).toBe(false);
    await expect(value.store.get(value.workflowId)).resolves.toMatchObject({
      trustedSignerHandoff: { phase: 'launch_attempted' },
    });

    releaseCommit();
    await expect(authorization).resolves.toBeUndefined();
    await expect(recovery).resolves.toBeNull();
  });

  it('fails closed after a burned wallet session when the outer record changes during the claim', async () => {
    const value = await harness({ trustedSigner: true });
    await prepareAndSimulate(value);
    const launched = await value.executor.sign(value.workflowId, value.walletSession);
    const request = value.trustedSignerRuntime.issueInputs.at(-1)?.request;
    const correlation = launched.trustedSignerHandoff;
    if (request === undefined || correlation?.phase !== 'launch_attempted') {
      throw new Error('trusted signer launch fixture missing');
    }

    let sessionBurned = false;
    const claimWalletSessionUse = vi.fn(async () => {
      sessionBurned = true;
      const entry = value.storage.onlyRecord();
      await value.storage.set({
        [entry.key]: { ...entry.value, revision: Number(entry.value.revision) + 1 },
      });
    });
    const assertFinalBrowserContext = vi.fn(async () => undefined);

    await expect(
      value.executor.authorizeTrustedSignerPromptStart({
        requestId: correlation.requestId,
        requestDigestHex: correlation.requestDigestHex,
        request,
        providerTimeMs: correlation.launchAttemptedAtMs,
        commitPromptStarted,
        claimWalletSessionUse,
        assertFinalBrowserContext,
      }),
    ).rejects.toThrow(/changed before an external side effect/i);
    expect(sessionBurned).toBe(true);
    expect(claimWalletSessionUse).toHaveBeenCalledOnce();
    expect(assertFinalBrowserContext).not.toHaveBeenCalled();
  });

  it('rechecks the exact outer transaction CAS before the final browser callback', async () => {
    let mutateDuringAuthorization = false;
    let authorizationStorage: MemoryStorage | null = null;
    const value = await harness({
      trustedSigner: true,
      actionState: async (_phase, minContextSlot) => {
        if (mutateDuringAuthorization && authorizationStorage !== null) {
          const entry = authorizationStorage.onlyRecord();
          await authorizationStorage.set({
            [entry.key]: { ...entry.value, revision: Number(entry.value.revision) + 1 },
          });
        }
        return { observedSlot: minContextSlot };
      },
    });
    authorizationStorage = value.storage;
    await prepareAndSimulate(value);
    const launched = await value.executor.sign(value.workflowId, value.walletSession);
    const correlation = launched.trustedSignerHandoff;
    const request = value.trustedSignerRuntime.issueInputs.at(-1)?.request;
    if (correlation?.phase !== 'launch_attempted' || request === undefined) {
      throw new Error('launch missing');
    }
    mutateDuringAuthorization = true;
    const finalBrowserContext = vi.fn(async () => undefined);
    const claimWalletSessionUse = vi.fn(async () => undefined);
    await expect(
      value.executor.authorizeTrustedSignerPromptStart({
        requestId: correlation.requestId,
        requestDigestHex: correlation.requestDigestHex,
        request,
        providerTimeMs: correlation.launchAttemptedAtMs,
        commitPromptStarted,
        claimWalletSessionUse,
        assertFinalBrowserContext: finalBrowserContext,
      }),
    ).rejects.toThrow(/changed before an external side effect/i);
    expect(claimWalletSessionUse).not.toHaveBeenCalled();
    expect(finalBrowserContext).not.toHaveBeenCalled();
  });

  it('cleans known pre-navigation failures but preserves an ambiguous launch marker', async () => {
    const beforeIssue = await harness({ trustedSigner: true });
    beforeIssue.trustedSignerRuntime.issueError = new Error('ISSUE_FAILED');
    await prepareAndSimulate(beforeIssue);
    await expect(
      beforeIssue.executor.sign(beforeIssue.workflowId, beforeIssue.walletSession),
    ).rejects.toThrow(/ISSUE_FAILED/);
    await expect(beforeIssue.store.get(beforeIssue.workflowId)).resolves.toMatchObject({
      walletPromptClaim: null,
      trustedSignerHandoff: null,
    });
    expect(beforeIssue.trustedSignerTabs.updates).toHaveLength(0);
    expect(beforeIssue.trustedSignerTabs.removes).toEqual([TRUSTED_SIGNER_TAB_ID]);

    const afterIssued = await harness({ trustedSigner: true });
    await prepareAndSimulate(afterIssued);
    const realStart = afterIssued.trustedSignerController.start.bind(
      afterIssued.trustedSignerController,
    );
    vi.spyOn(afterIssued.trustedSignerController, 'start').mockImplementation((input) =>
      realStart({
        ...input,
        persistLaunchAttempted: async () => {
          throw new Error('LAUNCH_MARKER_WRITE_FAILED');
        },
      }),
    );
    await expect(
      afterIssued.executor.sign(afterIssued.workflowId, afterIssued.walletSession),
    ).rejects.toThrow(/LAUNCH_MARKER_WRITE_FAILED/);
    await expect(afterIssued.store.get(afterIssued.workflowId)).resolves.toMatchObject({
      walletPromptClaim: null,
      trustedSignerHandoff: null,
    });
    expect(afterIssued.trustedSignerTabs.updates).toHaveLength(0);
    expect(afterIssued.trustedSignerTabs.removes).toEqual([TRUSTED_SIGNER_TAB_ID]);

    let walletPromptChecks = 0;
    const preNavigationDrift = await harness({
      trustedSigner: true,
      context: async (phase) => {
        if (phase === 'wallet_prompt' && ++walletPromptChecks === 3) {
          throw new Error('DOCUMENT_CHANGED_BEFORE_NAVIGATION');
        }
      },
    });
    await prepareAndSimulate(preNavigationDrift);
    await expect(
      preNavigationDrift.executor.sign(
        preNavigationDrift.workflowId,
        preNavigationDrift.walletSession,
      ),
    ).rejects.toThrow(/DOCUMENT_CHANGED_BEFORE_NAVIGATION/);
    await expect(
      preNavigationDrift.store.get(preNavigationDrift.workflowId),
    ).resolves.toMatchObject({
      walletPromptClaim: expect.any(Object),
      trustedSignerHandoff: { phase: 'launch_attempted' },
    });
    expect(preNavigationDrift.trustedSignerTabs.updates).toHaveLength(0);
    expect(preNavigationDrift.trustedSignerTabs.removes).toEqual([TRUSTED_SIGNER_TAB_ID]);

    const ambiguous = await harness({ trustedSigner: true });
    ambiguous.trustedSignerTabs.failUpdate = true;
    await prepareAndSimulate(ambiguous);
    await expect(
      ambiguous.executor.sign(ambiguous.workflowId, ambiguous.walletSession),
    ).rejects.toThrow(/AMBIGUOUS_SIGNER_NAVIGATION/);
    await expect(ambiguous.store.get(ambiguous.workflowId)).resolves.toMatchObject({
      walletPromptClaim: expect.any(Object),
      trustedSignerHandoff: { phase: 'launch_attempted' },
      signedTransactionBase64: null,
    });
    await expect(ambiguous.executor.sign(ambiguous.workflowId)).rejects.toBeInstanceOf(
      TrustedSignerTerminalOutcomeUnavailableError,
    );
    expect(ambiguous.trustedSignerRuntime.issueInputs).toHaveLength(1);
    expect(ambiguous.trustedSignerTabs.updates).toHaveLength(1);
    expect(ambiguous.wallet).not.toHaveBeenCalled();
  });

  it('retains a completed trusted signer launch when current page validation fails', async () => {
    let rejectRecovery = false;
    const value = await harness({
      trustedSigner: true,
      context: async (phase) => {
        if (rejectRecovery && phase === 'trusted_signer_recovery') {
          throw new Error('DOCUMENT_CHANGED');
        }
      },
    });
    await prepareAndSimulate(value);
    await value.executor.sign(value.workflowId, value.walletSession);
    value.trustedSignerRuntime.complete({
      operation: 'signTransaction',
      address: value.command.address,
      signedTransactionBase64: signReviewedTransaction(value.command, value.maker),
    });
    rejectRecovery = true;
    await expect(value.executor.sign(value.workflowId)).rejects.toThrow(/DOCUMENT_CHANGED/);
    await expect(value.store.get(value.workflowId)).resolves.toMatchObject({
      orchestration: { phase: 'awaiting_signature' },
      walletPromptClaim: expect.any(Object),
      trustedSignerHandoff: { phase: 'launch_attempted' },
      signedTransactionBase64: null,
    });
    expect(value.trustedSignerRuntime.completedAckInputs).toHaveLength(0);
    expect(value.wallet).not.toHaveBeenCalled();
  });

  it('retains cancellation across session-ACK and outer-remove failures, then retries safely', async () => {
    const value = await harness({ trustedSigner: true });
    await prepareAndSimulate(value);
    await value.executor.sign(value.workflowId, value.walletSession);
    value.trustedSignerRuntime.cancel();
    value.trustedSignerRuntime.cancelledAckError = new Error('SESSION_REMOVE_FAILED');

    await expect(value.executor.sign(value.workflowId)).rejects.toThrow(/SESSION_REMOVE_FAILED/);
    await expect(value.store.get(value.workflowId)).resolves.toMatchObject({
      walletPromptClaim: null,
      trustedSignerHandoff: {
        phase: 'cancelled_pending_ack',
        reason: 'USER_REJECTED',
      },
      signedTransactionBase64: null,
    });
    expect(value.trustedSignerRuntime.cancelledAckInputs).toHaveLength(1);

    value.trustedSignerRuntime.cancelledAckError = null;
    value.storage.removeError = new Error('OUTER_REMOVE_FAILED');
    await expect(value.executor.sign(value.workflowId)).rejects.toThrow(/OUTER_REMOVE_FAILED/);
    await expect(value.store.get(value.workflowId)).resolves.toMatchObject({
      trustedSignerHandoff: { phase: 'cancelled_pending_ack' },
    });
    expect(value.trustedSignerRuntime.terminal).toBeNull();

    value.storage.removeError = null;
    await expect(value.executor.sign(value.workflowId)).rejects.toThrow(/fresh workflow/i);
    await expect(value.store.get(value.workflowId)).resolves.toBeNull();
    expect(value.trustedSignerRuntime.cancelledAckInputs).toHaveLength(2);
    expect(value.wallet).not.toHaveBeenCalled();
  });

  it('never auto-reprompts a missing terminal session and requires explicit whole-record abandon', async () => {
    let economicActionsEnabled = true;
    const value = await harness({
      trustedSigner: true,
      economicActionsEnabled: () => economicActionsEnabled,
    });
    await prepareAndSimulate(value);
    await value.executor.sign(value.workflowId, value.walletSession);
    economicActionsEnabled = false;

    await expect(value.executor.sign(value.workflowId)).rejects.toBeInstanceOf(
      TrustedSignerTerminalOutcomeUnavailableError,
    );
    await expect(value.store.get(value.workflowId)).resolves.toMatchObject({
      walletPromptClaim: expect.any(Object),
      trustedSignerHandoff: { phase: 'launch_attempted' },
    });
    await expect(
      value.executor.acknowledgeInterruptedWalletPrompt(value.workflowId),
    ).resolves.toBeNull();
    await expect(value.store.get(value.workflowId)).resolves.toBeNull();
    expect(value.trustedSignerRuntime.issueInputs).toHaveLength(1);
    expect(value.trustedSignerTabs.updates).toHaveLength(1);
    expect(value.wallet).not.toHaveBeenCalled();
  });

  it('serializes concurrent trusted sign actions into one launch and zero legacy prompts', async () => {
    const value = await harness({ trustedSigner: true });
    await prepareAndSimulate(value);
    const results = await Promise.allSettled([
      value.executor.sign(value.workflowId, value.walletSession),
      value.executor.sign(value.workflowId, value.walletSession),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(value.trustedSignerRuntime.issueInputs).toHaveLength(1);
    expect(value.trustedSignerTabs.updates).toHaveLength(1);
    expect(value.wallet).not.toHaveBeenCalled();
    await expect(value.store.get(value.workflowId)).resolves.toMatchObject({
      trustedSignerHandoff: { phase: 'launch_attempted' },
    });
  });

  it('explicitly abandons an issued crash record without any prompt, recovery, or economic gate', async () => {
    const value = await harness({ trustedSigner: true, economicActionsEnabled: false });
    await persistIssuedTrustedSignerHandoff(value);
    await expect(value.executor.sign(value.workflowId)).rejects.toThrow(
      /explicitly acknowledged and abandoned/i,
    );
    await expect(
      value.executor.acknowledgeInterruptedWalletPrompt(value.workflowId),
    ).resolves.toBeNull();
    await expect(value.store.get(value.workflowId)).resolves.toBeNull();
    expect(value.trustedSignerRuntime.issueInputs).toHaveLength(0);
    expect(value.trustedSignerTabs.creates).toHaveLength(0);
    expect(value.wallet).not.toHaveBeenCalled();
  });

  it('blocks the legacy direct-sign path before RPC or wallet use when a handoff exists', async () => {
    const phases: ExecutionPhase[] = [];
    const value = await harness({
      context: async (phase) => {
        phases.push(phase);
      },
    });
    await persistIssuedTrustedSignerHandoff(value);
    const contextCount = phases.length;
    const domainCount = value.getChainDomainObservations();

    await expect(value.executor.sign(value.workflowId)).rejects.toThrow(/not available/);
    expect(phases).toHaveLength(contextCount);
    expect(value.getChainDomainObservations()).toBe(domainCount);
    expect(value.wallet).not.toHaveBeenCalled();
  });

  it('keeps an interrupted prompt claimed until an explicit acknowledgement', async () => {
    const wallet = vi.fn();
    const value = await harness({ wallet });
    const simulated = await prepareAndSimulate(value);
    const claimed = await updateTransactionWorkflowRecord(
      simulated,
      {
        walletPromptClaim: createTransactionWalletPromptPrelaunchClaim({
          record: simulated,
          requestId: '7de4ba54-d1c8-4df3-9e3d-6b3047160f72',
          requestedAtMs: NOW_MS,
          walletSession: value.walletSession,
        }),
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

  it('persists a nonsecret exact signer launch with ordered CAS transitions', async () => {
    const value = await harness();
    const simulated = await prepareAndSimulate(value);
    const requestId = '7de4ba54-d1c8-4df3-9e3d-6b3047160f72';
    const claimed = await updateTransactionWorkflowRecord(
      simulated,
      {
        walletPromptClaim: createTransactionWalletPromptPrelaunchClaim({
          record: simulated,
          requestId,
          requestedAtMs: NOW_MS,
          walletSession: value.walletSession,
        }),
      },
      NOW_MS,
    );
    await value.store.replace(simulated, claimed);
    const issuedCorrelation = {
      version: 1 as const,
      phase: 'issued' as const,
      requestId,
      requestDigestHex: 'ab'.repeat(32),
      operation: 'signTransaction' as const,
      expectedAddress: value.command.address,
      payloadDigestHex: claimed.orchestration.unsignedTransactionDigest,
      expectedSignerTabId: 23,
      issuedAtMs: NOW_MS,
      expiresAtMs: NOW_MS + 60_000,
      recoveryExpiresAtMs: claimed.expiresAtMs,
    };
    const issued = await updateTransactionWorkflowRecord(
      claimed,
      { trustedSignerHandoff: issuedCorrelation },
      NOW_MS,
    );
    await value.store.replace(claimed, issued);
    const serialized = JSON.stringify(value.storage.onlyRecord().value);
    expect(serialized).not.toContain('capability');
    expect(serialized).not.toContain('claimId');

    const launchedCorrelation = {
      ...issuedCorrelation,
      phase: 'launch_attempted' as const,
      launchAttemptedAtMs: NOW_MS + 1,
    };
    const launched = await updateTransactionWorkflowRecord(
      issued,
      { trustedSignerHandoff: launchedCorrelation },
      NOW_MS + 1,
    );
    const staleLaunch = await updateTransactionWorkflowRecord(
      issued,
      {
        trustedSignerHandoff: { ...launchedCorrelation, launchAttemptedAtMs: NOW_MS + 2 },
      },
      NOW_MS + 2,
    );
    await expect(
      updateTransactionWorkflowRecord(
        launched,
        {
          walletPromptClaim: null,
          trustedSignerHandoff: markTrustedSignerConsumedPendingAck(
            launchedCorrelation,
            NOW_MS + 2,
          ),
        },
        NOW_MS + 2,
      ),
    ).rejects.toThrow(/atomic persisted signed result/);
    await value.store.replace(issued, launched);
    await expect(value.store.replace(issued, staleLaunch)).rejects.toThrow(/changed concurrently/);
    await expect(value.store.get(value.workflowId)).resolves.toMatchObject({
      trustedSignerHandoff: {
        phase: 'launch_attempted',
        requestId,
        payloadDigestHex: claimed.orchestration.unsignedTransactionDigest,
      },
    });

    const signedTransaction = VersionedTransaction.deserialize(
      base64ToBytes(launched.reviewedTransaction.transactionBase64),
    );
    signedTransaction.sign([value.maker]);
    const signedBytes = signedTransaction.serialize();
    const signedTransactionDigest = await digestTransactionBytes(signedBytes);
    const signature = encodeBase58(signedTransaction.signatures[0]!);
    const signedOrchestration = reduceTransactionOrchestration(launched.orchestration, {
      type: 'wallet_signed',
      unsignedTransactionDigest: launched.orchestration.unsignedTransactionDigest,
      recentBlockhash: launched.orchestration.recentBlockhash,
      signedTransactionDigest,
      signature,
    });
    const consumed = await updateTransactionWorkflowRecord(
      launched,
      {
        orchestration: signedOrchestration,
        signedTransactionBase64: bytesToBase64(signedBytes),
        walletPromptClaim: null,
        trustedSignerHandoff: markTrustedSignerConsumedPendingAck(launchedCorrelation, NOW_MS + 3),
      },
      NOW_MS + 3,
    );
    await value.store.replace(launched, consumed);
    const acknowledged = await updateTransactionWorkflowRecord(
      consumed,
      { trustedSignerHandoff: null },
      NOW_MS + 4,
    );
    await value.store.replace(consumed, acknowledged);
    await expect(value.store.get(value.workflowId)).resolves.toMatchObject({
      trustedSignerHandoff: null,
      walletPromptClaim: null,
      signedTransactionBase64: bytesToBase64(signedBytes),
    });
  });

  it('atomically abandons an exact cancelled signer prompt without signed bytes', async () => {
    const value = await harness();
    const simulated = await prepareAndSimulate(value);
    const requestId = '7de4ba54-d1c8-4df3-9e3d-6b3047160f72';
    const claimed = await updateTransactionWorkflowRecord(
      simulated,
      {
        walletPromptClaim: createTransactionWalletPromptPrelaunchClaim({
          record: simulated,
          requestId,
          requestedAtMs: NOW_MS,
          walletSession: value.walletSession,
        }),
      },
      NOW_MS,
    );
    await value.store.replace(simulated, claimed);
    const issuedCorrelation = {
      version: 1 as const,
      phase: 'issued' as const,
      requestId,
      requestDigestHex: 'ab'.repeat(32),
      operation: 'signTransaction' as const,
      expectedAddress: value.command.address,
      payloadDigestHex: claimed.orchestration.unsignedTransactionDigest,
      expectedSignerTabId: 23,
      issuedAtMs: NOW_MS,
      expiresAtMs: NOW_MS + 60_000,
      recoveryExpiresAtMs: claimed.expiresAtMs,
    };
    const issued = await updateTransactionWorkflowRecord(
      claimed,
      { trustedSignerHandoff: issuedCorrelation },
      NOW_MS,
    );
    await value.store.replace(claimed, issued);
    const launchedCorrelation = {
      ...issuedCorrelation,
      phase: 'launch_attempted' as const,
      launchAttemptedAtMs: NOW_MS + 1,
    };
    const launched = await updateTransactionWorkflowRecord(
      issued,
      { trustedSignerHandoff: launchedCorrelation },
      NOW_MS + 1,
    );
    await value.store.replace(issued, launched);
    const cancelledCorrelation = markTrustedSignerCancelledPendingAck(launchedCorrelation, {
      reason: 'USER_REJECTED',
      cancelledAtMs: NOW_MS + 2,
      promptStarted: true,
    });
    await expect(
      updateTransactionWorkflowRecord(
        launched,
        { trustedSignerHandoff: cancelledCorrelation },
        NOW_MS + 2,
      ),
    ).rejects.toThrow(/atomically abandon/);
    const cancelled = await updateTransactionWorkflowRecord(
      launched,
      { walletPromptClaim: null, trustedSignerHandoff: cancelledCorrelation },
      NOW_MS + 2,
    );
    await value.store.replace(launched, cancelled);
    await expect(value.store.get(value.workflowId)).resolves.toMatchObject({
      walletPromptClaim: null,
      signedTransactionBase64: null,
      trustedSignerHandoff: {
        phase: 'cancelled_pending_ack',
        reason: 'USER_REJECTED',
        promptStarted: true,
      },
    });
    await expect(value.store.remove(value.workflowId)).rejects.toThrow(/terminalized/);
    await value.store.removeAfterTrustedSignerCancellation(cancelled);
    await expect(value.store.get(value.workflowId)).resolves.toBeNull();
  });

  it('fails closed on signer correlation tamper, secret injection, or outer-expiry escape', async () => {
    const value = await harness();
    const simulated = await prepareAndSimulate(value);
    const requestId = '7de4ba54-d1c8-4df3-9e3d-6b3047160f72';
    const claimed = await updateTransactionWorkflowRecord(
      simulated,
      {
        walletPromptClaim: createTransactionWalletPromptPrelaunchClaim({
          record: simulated,
          requestId,
          requestedAtMs: NOW_MS,
          walletSession: value.walletSession,
        }),
      },
      NOW_MS,
    );
    await value.store.replace(simulated, claimed);
    const correlation = {
      version: 1 as const,
      phase: 'issued' as const,
      requestId,
      requestDigestHex: 'ab'.repeat(32),
      operation: 'signTransaction' as const,
      expectedAddress: value.command.address,
      payloadDigestHex: claimed.orchestration.unsignedTransactionDigest,
      expectedSignerTabId: 23,
      issuedAtMs: NOW_MS,
      expiresAtMs: NOW_MS + 60_000,
      recoveryExpiresAtMs: claimed.expiresAtMs,
    };
    await expect(
      updateTransactionWorkflowRecord(
        claimed,
        {
          trustedSignerHandoff: {
            ...correlation,
            recoveryExpiresAtMs: claimed.expiresAtMs + 1,
          },
        },
        NOW_MS,
      ),
    ).rejects.toThrow(/handoff is invalid/);
    await expect(
      updateTransactionWorkflowRecord(
        claimed,
        {
          trustedSignerHandoff: {
            ...correlation,
            capability: 'A'.repeat(43),
          } as never,
        },
        NOW_MS,
      ),
    ).rejects.toThrow();

    const issued = await updateTransactionWorkflowRecord(
      claimed,
      { trustedSignerHandoff: correlation },
      NOW_MS,
    );
    const otherSimulated = await createTransactionWorkflowRecord({
      workflowId: claimed.workflowId,
      reviewedTransaction: claimed.reviewedTransaction,
      authenticatedDocument: DOCUMENT_B,
      orchestration: claimed.orchestration,
      expiresAtMs: claimed.expiresAtMs,
      nowMs: NOW_MS,
    });
    const otherClaimed = await updateTransactionWorkflowRecord(
      otherSimulated,
      {
        walletPromptClaim: createTransactionWalletPromptPrelaunchClaim({
          record: otherSimulated,
          requestId,
          requestedAtMs: NOW_MS,
          walletSession: walletSessionFor(
            otherSimulated.reviewedTransaction,
            otherSimulated.authenticatedDocument,
          ),
        }),
      },
      NOW_MS,
    );
    await expect(
      parseTransactionWorkflowRecord(
        {
          ...otherClaimed,
          trustedSignerHandoff: issued.trustedSignerHandoff,
          trustedSignerHandoffBindingDigest: issued.trustedSignerHandoffBindingDigest,
        },
        NOW_MS,
      ),
    ).rejects.toThrow(/handoff is invalid/);
    await value.store.replace(claimed, issued);
    const raw = value.storage.onlyRecord();
    value.storage.values.set(raw.key, {
      ...raw.value,
      trustedSignerHandoff: {
        ...(raw.value.trustedSignerHandoff as Record<string, unknown>),
        requestDigestHex: 'cd'.repeat(32),
      },
    });
    await expect(value.store.get(value.workflowId)).rejects.toThrow(/handoff is invalid/);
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
    await expect(value.executor.sign(value.workflowId, value.walletSession)).rejects.toThrow(
      /SESSION_CHANGED/,
    );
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
    await expect(value.executor.sign(value.workflowId, value.walletSession)).rejects.toThrow(
      /DOCUMENT_CHANGED/,
    );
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
    await expect(value.executor.sign(value.workflowId, value.walletSession)).rejects.toThrow(
      /DOCUMENT_CHANGED/,
    );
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
    await expect(value.executor.sign(value.workflowId, value.walletSession)).rejects.toThrow(
      /DOCUMENT_CHANGED/,
    );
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
    await expect(value.executor.sign(value.workflowId, value.walletSession)).rejects.toThrow(
      /DOCUMENT_CHANGED/,
    );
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
    await expect(value.executor.sign(value.workflowId, value.walletSession)).rejects.toThrow(
      /SOURCE_DELEGATE_MISSING/,
    );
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
    await expect(value.executor.sign(value.workflowId, value.walletSession)).rejects.toThrow(
      /DESTINATION_FROZEN/,
    );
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
    await expect(value.executor.sign(value.workflowId, value.walletSession)).rejects.toThrow(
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
    await expect(value.executor.sign(value.workflowId, value.walletSession)).rejects.toThrow(
      /DOCUMENT_CHANGED/,
    );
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

  it('rejects aliased v4 records and removes them from recovery listings and purge', async () => {
    const value = await harness();
    const record = await value.prepare();
    const aliasWorkflowId = `${value.workflowId}:alias`;
    const aliasKey = `desk:transaction-workflow:v4:${aliasWorkflowId}`;
    value.storage.values.set(aliasKey, structuredClone(record));

    await expect(value.store.get(aliasWorkflowId)).rejects.toMatchObject({
      code: 'INTENT_MISMATCH',
    });
    await expect(value.store.list()).resolves.toEqual([
      expect.objectContaining({ workflowId: value.workflowId }),
    ]);
    expect(value.storage.values.has(aliasKey)).toBe(false);

    value.storage.values.set(aliasKey, structuredClone(record));
    await expect(value.store.purgeInvalidExpiredOrRetainedTerminal()).resolves.toBe(1);
    expect(value.storage.values.has(aliasKey)).toBe(false);
    expect(value.storage.values.has(`desk:transaction-workflow:v4:${value.workflowId}`)).toBe(true);
  });

  it('purges obsolete privacy-sensitive exact-family versions while preserving unrelated storage', async () => {
    const value = await harness();
    value.storage.values.set('desk:transaction-workflow:v3:legacy-prompt', {
      walletPromptClaim: { capability: 'sensitive-v3-capability' },
    });
    value.storage.values.set('desk:transaction-workflow:v2:legacy-signed', {
      signedTransactionBase64: 'sensitive-v2-bytes',
    });
    value.storage.values.set('desk:transaction-workflow:v1:', { keep: true });
    value.storage.values.set('unrelated:setting', { keep: true });
    await expect(value.store.purgeInvalidExpiredOrRetainedTerminal()).resolves.toBe(3);
    expect(value.storage.values.has('desk:transaction-workflow:v3:legacy-prompt')).toBe(false);
    expect(value.storage.values.has('desk:transaction-workflow:v2:legacy-signed')).toBe(false);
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
