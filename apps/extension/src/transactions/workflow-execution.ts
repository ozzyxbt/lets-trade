import { base64ToBytes, bytesToBase64, decodeCanonicalOffer } from '@desk/domain';
import {
  clearAddressLookupTableLifecycleSubmission,
  createTransactionOrchestrationState,
  digestTransactionBytes,
  getTransactionOrchestrationAction,
  mapSolanaError,
  parseTransactionOrchestrationState,
  reconcileAddressLookupTableLifecycle,
  recordAddressLookupTableLifecycleSubmission,
  reduceTransactionOrchestration,
  SolanaClientError,
  type AddressLookupTableLifecycleState,
} from '@desk/solana-client';

import {
  P0_SAFE_MAX_GIVE_NFTS,
  ReviewedTransactionCommandSchema,
  validateSignedReviewedTransactionCommand,
  validateReviewedTransactionCommand,
  type ReviewedTransactionCommand,
} from '../bridge/reviewed-signing';
import type { AuthenticatedDocumentBinding } from '../bridge/authenticated-document';
import { authenticatedWalletSessionSnapshotFromReference } from '../bridge/authenticated-wallet-session-reference';
import type { AuthenticatedWalletSessionPrelaunchSnapshot } from '../bridge/authenticated-wallet-session';
import { WalletContextBindingSchema } from '../bridge/wallet-session';
import {
  markTrustedSignerCancelledPendingAck,
  markTrustedSignerConsumedPendingAck,
  TrustedSignerLaunchAuthorizationReceiptSchema,
  TrustedSignerLaunchBoundsSchema,
  TrustedSignerPersistenceReceiptSchema,
  type TrustedSignerHandoffController,
} from '../bridge/trusted-signer-handoff';
import { TrustedSignerTerminalOutcomeUnavailableError } from '../bridge/trusted-signer-runtime';
import {
  assertWalletPreservedTransaction,
  assertWalletSignatureAuthentic,
} from '../bridge/transaction-integrity';
import {
  getFinalizedAddressLookupTableObservation,
  getFinalizedBlockHeight,
  getFinalizedChainDomainObservation,
  getFinalizedSignatureObservation,
  sendExactSignedTransaction,
  simulateExactUnsignedTransaction,
  type FinalizedChainDomainObservation,
  type FinalizedSignatureObservation,
} from '../lib/transaction-rpc';
import {
  createTransactionWalletPromptPrelaunchClaim,
  createTransactionWorkflowRecord,
  extractReviewedTransactionSignature,
  transactionOperationForAction,
  updateTransactionWorkflowRecord,
  type TransactionWorkflowStore,
  type TransactionWorkflowRecord,
} from './workflow-store';
import { authenticatePersistedReviewedTransaction } from './workflow-authentication';
import {
  assertTrustedSignerRequestMatchesWorkflow,
  transactionTrustedSignerExpectation,
} from './trusted-signer-workflow';

export type ApiProtocolDomain = Readonly<{
  cluster: 'localnet' | 'devnet';
  clusterGenesisHash: string;
  programId: string;
  usdcMint: string;
  allowedTokenPrograms: readonly string[];
  finality: 'finalized';
  feeBps: 0;
  maxGiveNfts: number;
}>;

export type TransactionWorkflowExecutionDependencies = Readonly<{
  store: TransactionWorkflowStore;
  rpcUrl: string;
  configuredProgramId: string;
  configuredChain: 'solana:localnet' | 'solana:devnet';
  economicActionsEnabled: () => boolean;
  assertExecutionContext: (
    command: ReviewedTransactionCommand,
    phase:
      | 'prepare'
      | 'simulation'
      | 'wallet_prompt'
      | 'post_wallet'
      | 'trusted_signer_recovery'
      | 'send'
      | 'observe'
      | 'recovery_observe',
    authenticatedDocument: AuthenticatedDocumentBinding,
  ) => Promise<void>;
  assertFinalizedActionState: (
    command: ReviewedTransactionCommand,
    phase: 'simulation' | 'wallet_prompt' | 'post_wallet' | 'send',
    minContextSlot: number,
  ) => Promise<{ observedSlot: number }>;
  getApiProtocolDomain: () => Promise<ApiProtocolDomain>;
  requestWalletSignature: (
    command: ReviewedTransactionCommand,
    authenticatedDocument: AuthenticatedDocumentBinding,
    onWalletInvocationStarted: () => void,
    assertInvocationReady: () => Promise<void>,
  ) => Promise<{ signedTransactionBase64: string }>;
  trustedSignerHandoff?: Readonly<{
    controller: Pick<
      TrustedSignerHandoffController,
      'start' | 'recoverOutcome' | 'acknowledgeDurablyConsumed' | 'acknowledgeDurablyCancelled'
    >;
    signerOrigin: string;
    extensionId: string;
  }>;
  now?: () => number;
  getBlockHeight?: typeof getFinalizedBlockHeight;
  getChainDomain?: typeof getFinalizedChainDomainObservation;
  getSignatureObservation?: typeof getFinalizedSignatureObservation;
  getAltObservation?: typeof getFinalizedAddressLookupTableObservation;
  simulate?: typeof simulateExactUnsignedTransaction;
  send?: typeof sendExactSignedTransaction;
}>;

type PrepareTransactionWorkflowInput = Readonly<{
  workflowId: string;
  reviewedTransaction: ReviewedTransactionCommand;
  authenticatedDocument: AuthenticatedDocumentBinding;
  lastValidBlockHeight: string;
  expiresAtMs: number;
  altLifecycleState?: AddressLookupTableLifecycleState;
}>;

export type TransactionTrustedSignerPromptStartContext = Readonly<{
  workflowId: string;
  reviewedTransaction: ReviewedTransactionCommand;
  authenticatedDocument: AuthenticatedDocumentBinding;
  expectedSignerTabId: number;
  walletSession: AuthenticatedWalletSessionPrelaunchSnapshot;
}>;

export type AuthorizeTransactionTrustedSignerPromptStartInput = Readonly<{
  requestId: string;
  requestDigestHex: string;
  request: unknown;
  /** Runtime clock captured for this exact PROMPT_STARTED attempt. */
  providerTimeMs: number;
  /**
   * Irreversibly burns the exact authenticated wallet session for this signer
   * request. A successful claim is intentionally not rolled back if a later
   * outer-workflow CAS or browser check fails.
   */
  claimWalletSessionUse: (context: TransactionTrustedSignerPromptStartContext) => Promise<void>;
  /**
   * Provider-time browser/session proof run immediately before and after the
   * capability commit. It must fail closed if either the reviewed marketplace
   * document or visible signer document changed.
   */
  assertFinalBrowserContext: (context: TransactionTrustedSignerPromptStartContext) => Promise<void>;
  /** Irreversibly commits the capability burn under the outer workflow lock. */
  commitPromptStarted: () => Promise<void>;
}>;

/** Promise-tail lock: one workflow ID can have only one transition in flight. */
export class WorkflowSerialExecutor {
  readonly #tails = new Map<string, Promise<void>>();

  async run<T>(workflowId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#tails.get(workflowId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.catch(() => undefined).then(() => gate);
    this.#tails.set(workflowId, tail);
    await previous.catch(() => undefined);
    try {
      return await work();
    } finally {
      release();
      if (this.#tails.get(workflowId) === tail) this.#tails.delete(workflowId);
    }
  }
}

function requireWorkflow(record: TransactionWorkflowRecord | null): TransactionWorkflowRecord {
  if (record === null) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Transaction workflow was not found.');
  }
  return record;
}

function assertEconomicActionsEnabled(enabled: () => boolean): void {
  if (!enabled()) {
    throw new SolanaClientError(
      'INTENT_MISMATCH',
      'Economic actions remain disabled until every P0 integration gate is complete.',
    );
  }
}

function exactJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function transactionPromptStartContext(
  record: TransactionWorkflowRecord,
  expectedSignerTabId: number,
): TransactionTrustedSignerPromptStartContext {
  const promptClaim = record.walletPromptClaim;
  if (promptClaim === null) {
    throw new SolanaClientError(
      'INTENT_MISMATCH',
      'Trusted signer prompt authorization lacks its authenticated wallet session reference.',
    );
  }
  const reviewedTransaction = ReviewedTransactionCommandSchema.parse(record.reviewedTransaction);
  const walletSession = authenticatedWalletSessionSnapshotFromReference({
    reference: promptClaim.walletSession,
    address: reviewedTransaction.address,
    binding: WalletContextBindingSchema.parse({
      tabId: reviewedTransaction.tabId,
      origin: reviewedTransaction.origin,
      routeKey: reviewedTransaction.routeKey,
      targetMint: reviewedTransaction.targetMint,
      chain: reviewedTransaction.chain,
    }),
    authenticatedDocument: record.authenticatedDocument,
  });
  return Object.freeze({
    workflowId: record.workflowId,
    reviewedTransaction: Object.freeze(reviewedTransaction),
    authenticatedDocument: walletSession.authenticatedDocument,
    expectedSignerTabId,
    walletSession,
  });
}

export class TransactionWorkflowExecutor {
  readonly #dependencies: TransactionWorkflowExecutionDependencies;
  readonly #serial = new WorkflowSerialExecutor();

  constructor(dependencies: TransactionWorkflowExecutionDependencies) {
    this.#dependencies = dependencies;
  }

  #now(): number {
    return (this.#dependencies.now ?? Date.now)();
  }

  async #assertLiveDomain(
    command: ReviewedTransactionCommand,
  ): Promise<FinalizedChainDomainObservation> {
    if (
      command.chain !== this.#dependencies.configuredChain ||
      command.review.programId !== this.#dependencies.configuredProgramId
    ) {
      throw new SolanaClientError(
        'DOMAIN_MISMATCH',
        'Reviewed transaction differs from the extension build domain.',
      );
    }
    const [chain, api] = await Promise.all([
      (this.#dependencies.getChainDomain ?? getFinalizedChainDomainObservation)({
        rpcUrl: this.#dependencies.rpcUrl,
        programId: this.#dependencies.configuredProgramId,
      }),
      this.#dependencies.getApiProtocolDomain(),
    ]);
    const offer = decodeCanonicalOffer(base64ToBytes(command.review.canonicalOfferBase64));
    const giveNftCount = offer.give.filter((leg) => leg.type === 'nft').length;
    const offerTokenPrograms = [...offer.get, ...offer.give]
      .filter((leg) => leg.type === 'nft')
      .map((leg) => leg.tokenProgram);
    const offerUsdcMints = [...offer.get, ...offer.give]
      .filter((leg) => leg.type === 'spl_token')
      .map((leg) => leg.mint);
    const expectedCluster = this.#dependencies.configuredChain.replace('solana:', '');
    const tokenProgramsMatch =
      api.allowedTokenPrograms.length === chain.protocolConfigAllowedTokenPrograms.length &&
      api.allowedTokenPrograms.every(
        (program, index) => program === chain.protocolConfigAllowedTokenPrograms[index],
      );
    const pausedForUnsafeAction = chain.protocolConfigPaused && command.review.action !== 'cancel';
    if (
      api.cluster !== expectedCluster ||
      api.finality !== 'finalized' ||
      api.feeBps !== 0 ||
      api.programId !== this.#dependencies.configuredProgramId ||
      chain.programId !== this.#dependencies.configuredProgramId ||
      command.review.programId !== api.programId ||
      command.review.expectedClusterGenesisHash !== api.clusterGenesisHash ||
      command.review.expectedClusterGenesisHash !== chain.genesisHash ||
      chain.protocolConfigGenesisHash !== chain.genesisHash ||
      pausedForUnsafeAction ||
      chain.protocolConfigFeeBps !== 0 ||
      api.usdcMint !== chain.protocolConfigUsdcMint ||
      !tokenProgramsMatch ||
      offerTokenPrograms.some((program) => !api.allowedTokenPrograms.includes(program)) ||
      offerUsdcMints.some((mint) => mint !== api.usdcMint) ||
      !Number.isInteger(api.maxGiveNfts) ||
      api.maxGiveNfts < 1 ||
      api.maxGiveNfts > P0_SAFE_MAX_GIVE_NFTS ||
      api.maxGiveNfts !== chain.protocolConfigMaxGiveNfts ||
      giveNftCount > api.maxGiveNfts
    ) {
      throw new SolanaClientError(
        'DOMAIN_MISMATCH',
        'Finalized RPC, API config, on-chain ProtocolConfig, and reviewed domain disagree.',
      );
    }
    return chain;
  }

  async #observeBlockHeight(record: TransactionWorkflowRecord): Promise<TransactionWorkflowRecord> {
    const current = await this.#dependencies.store.assertUnchanged(record);
    const blockHeight = await (this.#dependencies.getBlockHeight ?? getFinalizedBlockHeight)({
      rpcUrl: this.#dependencies.rpcUrl,
    });
    const orchestration = reduceTransactionOrchestration(current.orchestration, {
      type: 'block_height_observed',
      blockHeight,
    });
    const next = await updateTransactionWorkflowRecord(current, { orchestration }, this.#now());
    await this.#dependencies.store.replace(current, next);
    return next;
  }

  async #reconcileAltBeforePrepare(input: {
    command: ReviewedTransactionCommand;
    state: AddressLookupTableLifecycleState;
  }): Promise<AddressLookupTableLifecycleState> {
    if (input.command.review.action !== 'alt_lifecycle') return input.state;
    const observation = await (
      this.#dependencies.getAltObservation ?? getFinalizedAddressLookupTableObservation
    )({
      rpcUrl: this.#dependencies.rpcUrl,
      tableAddress: input.command.review.plan.tableAddress,
    });
    if (
      observation.kind === 'missing' &&
      input.command.review.stepIndex === 0 &&
      BigInt(observation.observedSlot) > BigInt(input.command.review.plan.recentSlot) + 150n
    ) {
      throw new SolanaClientError(
        'BLOCKHASH_EXPIRED',
        'ALT create recentSlot is stale; build a fresh plan/table address and review it again.',
      );
    }
    const reconciliation = reconcileAddressLookupTableLifecycle(input.state, observation);
    if (
      reconciliation.action.kind !== 'submit_step' ||
      reconciliation.action.stepIndex !== input.command.review.stepIndex
    ) {
      throw new SolanaClientError(
        'ADDRESS_LOOKUP_MISMATCH',
        'Reviewed ALT transaction is not the next finalized lifecycle step.',
      );
    }
    return reconciliation.state;
  }

  async #assertFinalizedActionState(
    record: TransactionWorkflowRecord,
    phase: 'simulation' | 'wallet_prompt' | 'post_wallet' | 'send',
    minContextSlot: number,
  ): Promise<number> {
    const action = await this.#dependencies.assertFinalizedActionState(
      record.reviewedTransaction,
      phase,
      minContextSlot,
    );
    let observedSlot = Math.max(minContextSlot, action.observedSlot);
    if (record.reviewedTransaction.review.action !== 'alt_lifecycle') return observedSlot;
    if (record.altLifecycleState === null) {
      throw new SolanaClientError(
        'ADDRESS_LOOKUP_MISMATCH',
        'Reviewed ALT step has no authenticated lifecycle state.',
      );
    }
    let lifecycle = record.altLifecycleState;
    if (lifecycle.inFlight !== null) {
      if (
        phase !== 'send' ||
        record.sendClaim === null ||
        lifecycle.inFlight.stepIndex !== record.reviewedTransaction.review.stepIndex ||
        lifecycle.inFlight.signature !== record.sendClaim.signature
      ) {
        throw new SolanaClientError(
          'ADDRESS_LOOKUP_MISMATCH',
          'Reviewed ALT lifecycle already has a different submission in flight.',
        );
      }
      // The send claim is persisted before the network call. For the immediate
      // pre-send check, reconcile a pure validation view with that unsent claim
      // removed; the persisted crash-recovery state remains unchanged.
      lifecycle = clearAddressLookupTableLifecycleSubmission(
        lifecycle,
        lifecycle.inFlight.signature,
      );
    }
    const observation = await (
      this.#dependencies.getAltObservation ?? getFinalizedAddressLookupTableObservation
    )({
      rpcUrl: this.#dependencies.rpcUrl,
      tableAddress: record.reviewedTransaction.review.plan.tableAddress,
      minContextSlot: observedSlot,
    });
    if (
      observation.kind === 'missing' &&
      record.reviewedTransaction.review.stepIndex === 0 &&
      BigInt(observation.observedSlot) >
        BigInt(record.reviewedTransaction.review.plan.recentSlot) + 150n
    ) {
      throw new SolanaClientError(
        'BLOCKHASH_EXPIRED',
        'ALT create recentSlot is stale; build and review a fresh table plan.',
      );
    }
    const reconciliation = reconcileAddressLookupTableLifecycle(lifecycle, observation);
    if (
      reconciliation.action.kind !== 'submit_step' ||
      reconciliation.action.stepIndex !== record.reviewedTransaction.review.stepIndex
    ) {
      throw new SolanaClientError(
        'ADDRESS_LOOKUP_MISMATCH',
        'Reviewed ALT step is no longer the exact next finalized lifecycle action.',
      );
    }
    observedSlot = Math.max(observedSlot, observation.observedSlot);
    return observedSlot;
  }

  async prepare(input: PrepareTransactionWorkflowInput): Promise<TransactionWorkflowRecord> {
    return this.#serial.run(input.workflowId, async () => {
      if ((await this.#dependencies.store.get(input.workflowId)) !== null) {
        throw new SolanaClientError('INTENT_MISMATCH', 'Transaction workflow already exists.');
      }
      await this.#dependencies.assertExecutionContext(
        input.reviewedTransaction,
        'prepare',
        input.authenticatedDocument,
      );
      await this.#assertLiveDomain(input.reviewedTransaction);
      await validateReviewedTransactionCommand(input.reviewedTransaction, undefined, {
        rpcUrl: this.#dependencies.rpcUrl,
      });
      let altLifecycleState = input.altLifecycleState;
      if (input.reviewedTransaction.review.action === 'alt_lifecycle') {
        if (altLifecycleState === undefined) {
          throw new SolanaClientError(
            'ADDRESS_LOOKUP_MISMATCH',
            'ALT workflow requires its parsed deterministic lifecycle state.',
          );
        }
        altLifecycleState = await this.#reconcileAltBeforePrepare({
          command: input.reviewedTransaction,
          state: altLifecycleState,
        });
      } else if (altLifecycleState !== undefined) {
        throw new SolanaClientError(
          'ADDRESS_LOOKUP_MISMATCH',
          'Only ALT workflows may include lifecycle state.',
        );
      }

      const unsignedTransactionDigest = await digestTransactionBytes(
        base64ToBytes(input.reviewedTransaction.transactionBase64),
      );
      let orchestration = createTransactionOrchestrationState({
        operationId: input.workflowId,
        operation: transactionOperationForAction(input.reviewedTransaction.review.action),
        unsignedTransactionDigest,
        recentBlockhash: input.reviewedTransaction.review.recentBlockhash,
        lastValidBlockHeight: input.lastValidBlockHeight,
        maxSimulationAttempts: 1,
        // P0 sends once. Any actual/ambiguous invocation remains
        // observation-only until coherent finalized success/failure/absence.
        maxSameBytesSendAttempts: 1,
      });
      const currentBlockHeight = await (
        this.#dependencies.getBlockHeight ?? getFinalizedBlockHeight
      )({ rpcUrl: this.#dependencies.rpcUrl });
      orchestration = reduceTransactionOrchestration(orchestration, {
        type: 'block_height_observed',
        blockHeight: currentBlockHeight,
      });
      const record = await createTransactionWorkflowRecord({
        workflowId: input.workflowId,
        reviewedTransaction: input.reviewedTransaction,
        authenticatedDocument: input.authenticatedDocument,
        orchestration,
        expiresAtMs: input.expiresAtMs,
        ...(altLifecycleState === undefined ? {} : { altLifecycleState }),
        nowMs: this.#now(),
      });
      await this.#dependencies.store.create(record);
      return record;
    });
  }

  async get(workflowId: string): Promise<TransactionWorkflowRecord | null> {
    return this.#serial.run(workflowId, () => this.#dependencies.store.get(workflowId));
  }

  /**
   * Provider-time authorization immediately before PROMPT_STARTED. It resolves
   * the non-secret public correlation back to one durable launch, serializes on
   * that workflow, reconstructs the complete transient request, and re-runs
   * the current semantic and finalized protocol checks. The capability burn
   * is bracketed by browser/session proofs while the outer lock remains held.
   */
  async authorizeTrustedSignerPromptStart(
    input: AuthorizeTransactionTrustedSignerPromptStartInput,
  ): Promise<void> {
    const located = await this.#dependencies.store.findExactTrustedSignerLaunch(
      input.requestId,
      input.requestDigestHex,
    );
    return this.#serial.run(located.workflowId, async () => {
      const current = await this.#dependencies.store.findExactTrustedSignerLaunch(
        input.requestId,
        input.requestDigestHex,
      );
      if (current.workflowId !== located.workflowId) {
        throw new SolanaClientError(
          'INTENT_MISMATCH',
          'Trusted signer request resolved to a different transaction workflow.',
        );
      }
      const correlation = current.trustedSignerHandoff;
      const promptClaim = current.walletPromptClaim;
      const dependency = this.#dependencies.trustedSignerHandoff;
      if (
        correlation?.phase !== 'launch_attempted' ||
        promptClaim === null ||
        dependency === undefined
      ) {
        throw new SolanaClientError(
          'INTENT_MISMATCH',
          'Trusted signer prompt authorization lacks its exact launched workflow.',
        );
      }
      if (
        !Number.isSafeInteger(input.providerTimeMs) ||
        input.providerTimeMs < correlation.launchAttemptedAtMs ||
        input.providerTimeMs >= correlation.expiresAtMs ||
        input.providerTimeMs >= promptClaim.walletSession.sessionExpiresAtMs
      ) {
        throw new SolanaClientError(
          'INTENT_MISMATCH',
          'Trusted signer provider-time clock is outside the exact launched request.',
        );
      }
      await this.#dependencies.store.assertUnchanged(current);
      await assertTrustedSignerRequestMatchesWorkflow({
        rawRequest: input.request,
        rawCorrelation: correlation,
        expectation: transactionTrustedSignerExpectation(
          current.reviewedTransaction,
          current.authenticatedDocument,
        ),
        signerOrigin: dependency.signerOrigin,
        extensionId: dependency.extensionId,
        requestExpiresAtMs: promptClaim.walletSession.sessionExpiresAtMs,
        resourceExpiresAtMs: current.expiresAtMs,
      });
      assertEconomicActionsEnabled(this.#dependencies.economicActionsEnabled);
      await validateReviewedTransactionCommand(current.reviewedTransaction, undefined, {
        rpcUrl: this.#dependencies.rpcUrl,
      });
      const chain = await this.#assertLiveDomain(current.reviewedTransaction);
      await this.#assertFinalizedActionState(current, 'wallet_prompt', chain.observedSlot);
      const blockHeight = await (this.#dependencies.getBlockHeight ?? getFinalizedBlockHeight)({
        rpcUrl: this.#dependencies.rpcUrl,
      });
      const orchestration = reduceTransactionOrchestration(current.orchestration, {
        type: 'block_height_observed',
        blockHeight,
      });
      if (getTransactionOrchestrationAction(orchestration).kind !== 'request_wallet_signature') {
        throw new SolanaClientError(
          'BLOCKHASH_EXPIRED',
          'Transaction expired before provider-time wallet authorization.',
        );
      }
      const callbackContext = transactionPromptStartContext(
        current,
        correlation.expectedSignerTabId,
      );
      await this.#dependencies.store.assertUnchanged(current);
      assertEconomicActionsEnabled(this.#dependencies.economicActionsEnabled);
      await input.claimWalletSessionUse(callbackContext);
      await this.#dependencies.store.assertUnchanged(current);
      assertEconomicActionsEnabled(this.#dependencies.economicActionsEnabled);
      await input.assertFinalBrowserContext(
        transactionPromptStartContext(current, correlation.expectedSignerTabId),
      );
      // Keep the outer record locked until the exact capability CAS, durable
      // prompt-start write, post-write deadline check, and a fresh browser
      // proof after persistence have completed.
      await input.commitPromptStarted();
      await input.assertFinalBrowserContext(
        transactionPromptStartContext(current, correlation.expectedSignerTabId),
      );
    });
  }

  /**
   * Explicit recovery after MV3 termination during a wallet prompt. It never
   * launches another prompt: authenticated terminal receipts are finalized,
   * while an unlaunched or provably session-missing attempt is abandoned as a
   * whole workflow so a fresh review is required.
   */
  async acknowledgeInterruptedWalletPrompt(
    workflowId: string,
  ): Promise<TransactionWorkflowRecord | null> {
    return this.#serial.run(workflowId, async () => {
      const record = requireWorkflow(await this.#dependencies.store.get(workflowId));
      const trusted = this.#dependencies.trustedSignerHandoff;
      if (trusted !== undefined && record.trustedSignerHandoff !== null) {
        const handoff = record.trustedSignerHandoff;
        if (handoff.phase === 'consumed_pending_ack') {
          return this.#acknowledgeTrustedSignerConsumed(record);
        }
        if (handoff.phase === 'cancelled_pending_ack') {
          return this.#acknowledgeTrustedSignerCancelled(record);
        }
        if (handoff.phase === 'issued') {
          await this.#dependencies.store.removeAfterTrustedSignerAbandonment(record);
          return null;
        }
        if (handoff.phase === 'launch_attempted') {
          const expectation = transactionTrustedSignerExpectation(
            record.reviewedTransaction,
            record.authenticatedDocument,
          );
          try {
            const outcome = await trusted.controller.recoverOutcome({
              correlation: handoff,
              ...expectation,
            });
            if (outcome.status === 'cancelled') {
              return this.#terminalizeTrustedSignerCancellation({
                launched: record,
                cancellation: outcome.cancellation,
              });
            }
            throw new SolanaClientError(
              'INTENT_MISMATCH',
              'A completed trusted signer result is available; recover it instead of abandoning.',
            );
          } catch (error) {
            if (!(error instanceof TrustedSignerTerminalOutcomeUnavailableError)) throw error;
          }
          await this.#dependencies.store.removeAfterTrustedSignerAbandonment(record);
          return null;
        }
        throw new SolanaClientError(
          'INTENT_MISMATCH',
          'Trusted signer interruption is not explicitly abandonable.',
        );
      }
      if (
        record.orchestration.phase !== 'awaiting_signature' ||
        record.walletPromptClaim === null
      ) {
        throw new SolanaClientError(
          'INTENT_MISMATCH',
          'Workflow has no interrupted wallet prompt to acknowledge.',
        );
      }
      // The workflow remains bound to the old document and cannot be safely
      // prompted again after reload. Explicit ACK abandons it completely; the
      // user must build, simulate, and review fresh bytes in a new workflow.
      await this.#dependencies.store.remove(record.workflowId);
      return null;
    });
  }

  async abandonUnattemptedWorkflow(workflowId: string): Promise<null> {
    return this.#serial.run(workflowId, async () => {
      const record = requireWorkflow(await this.#dependencies.store.get(workflowId));
      if (
        record.sendClaim !== null ||
        record.orchestration.sendAttempts > 0 ||
        record.orchestration.phase === 'confirming' ||
        record.orchestration.phase === 'finalized'
      ) {
        throw new SolanaClientError(
          'INTENT_MISMATCH',
          'An attempted signature must remain available for observation recovery.',
        );
      }
      await this.#dependencies.store.remove(record.workflowId);
      return null;
    });
  }

  async simulate(workflowId: string): Promise<TransactionWorkflowRecord> {
    return this.#serial.run(workflowId, async () => {
      let record = requireWorkflow(await this.#dependencies.store.get(workflowId));
      const initialAction = getTransactionOrchestrationAction(record.orchestration);
      if (initialAction.kind !== 'simulate_exact_unsigned_transaction') {
        throw new SolanaClientError(
          'INTENT_MISMATCH',
          'Workflow is not awaiting exact simulation.',
        );
      }
      const chain = await this.#assertLiveDomain(record.reviewedTransaction);
      record = await this.#observeBlockHeight(record);
      if (record.orchestration.phase === 'needs_rebuild') return record;
      const action = getTransactionOrchestrationAction(record.orchestration);
      if (action.kind !== 'simulate_exact_unsigned_transaction') {
        throw new SolanaClientError(
          'INTENT_MISMATCH',
          'Simulation transition changed unexpectedly.',
        );
      }
      await validateReviewedTransactionCommand(record.reviewedTransaction, undefined, {
        rpcUrl: this.#dependencies.rpcUrl,
      });
      const current = await this.#dependencies.store.assertUnchanged(record);
      try {
        await this.#dependencies.assertExecutionContext(
          current.reviewedTransaction,
          'simulation',
          current.authenticatedDocument,
        );
        const actionStateSlot = await this.#assertFinalizedActionState(
          current,
          'simulation',
          chain.observedSlot,
        );
        await this.#dependencies.store.assertUnchanged(current);
        const result = await (this.#dependencies.simulate ?? simulateExactUnsignedTransaction)({
          rpcUrl: this.#dependencies.rpcUrl,
          transaction: base64ToBytes(current.reviewedTransaction.transactionBase64),
          minContextSlot: actionStateSlot,
        });
        const orchestration = reduceTransactionOrchestration(current.orchestration, {
          type: 'simulation_succeeded',
          unsignedTransactionDigest: action.unsignedTransactionDigest,
          unitsConsumed: result.unitsConsumed,
        });
        const next = await updateTransactionWorkflowRecord(current, { orchestration }, this.#now());
        await this.#dependencies.store.replace(current, next);
        return next;
      } catch (error) {
        const mapped = mapSolanaError(error);
        const orchestration = reduceTransactionOrchestration(current.orchestration, {
          type: 'simulation_failed',
          unsignedTransactionDigest: action.unsignedTransactionDigest,
          code: mapped.code,
          retryable: false,
        });
        const next = await updateTransactionWorkflowRecord(current, { orchestration }, this.#now());
        await this.#dependencies.store.replace(current, next);
        return next;
      }
    });
  }

  async #clearKnownFailedWalletPrompt(
    claimed: TransactionWorkflowRecord,
  ): Promise<TransactionWorkflowRecord> {
    const current = await this.#dependencies.store.assertUnchanged(claimed);
    const next = await updateTransactionWorkflowRecord(
      current,
      { walletPromptClaim: null },
      this.#now(),
    );
    await this.#dependencies.store.replace(current, next);
    return next;
  }

  async #clearKnownFailedTrustedSignerLaunch(
    workflowId: string,
    requestId: string,
  ): Promise<TransactionWorkflowRecord | null> {
    const current = await this.#dependencies.store.get(workflowId);
    if (
      current === null ||
      current.walletPromptClaim?.requestId !== requestId ||
      (current.trustedSignerHandoff !== null && current.trustedSignerHandoff.phase !== 'issued')
    ) {
      return current;
    }
    const next = await updateTransactionWorkflowRecord(
      current,
      { walletPromptClaim: null, trustedSignerHandoff: null },
      this.#now(),
    );
    await this.#dependencies.store.replace(current, next);
    return next;
  }

  async #launchTrustedSigner(input: {
    claimed: TransactionWorkflowRecord;
    prePromptObservedSlot: number;
  }): Promise<TransactionWorkflowRecord> {
    const dependency = this.#dependencies.trustedSignerHandoff;
    if (dependency === undefined) {
      throw new SolanaClientError('INTENT_MISMATCH', 'Trusted signer handoff is unavailable.');
    }
    const promptClaim = input.claimed.walletPromptClaim;
    if (promptClaim === null) {
      throw new SolanaClientError(
        'INTENT_MISMATCH',
        'Trusted signer launch requires an exact durable prelaunch claim.',
      );
    }
    let persisted = input.claimed;
    const expectation = transactionTrustedSignerExpectation(
      input.claimed.reviewedTransaction,
      input.claimed.authenticatedDocument,
    );
    try {
      await this.#dependencies.store.assertUnchanged(input.claimed);
      await this.#dependencies.assertExecutionContext(
        input.claimed.reviewedTransaction,
        'wallet_prompt',
        input.claimed.authenticatedDocument,
      );
      await this.#assertFinalizedActionState(
        input.claimed,
        'wallet_prompt',
        input.prePromptObservedSlot,
      );
      await this.#dependencies.store.assertUnchanged(input.claimed);
      await this.#dependencies.assertExecutionContext(
        input.claimed.reviewedTransaction,
        'wallet_prompt',
        input.claimed.authenticatedDocument,
      );

      await dependency.controller.start({
        requestId: promptClaim.requestId,
        context: expectation.context,
        requestExpiresAtMs: promptClaim.walletSession.sessionExpiresAtMs,
        resourceExpiresAtMs: input.claimed.expiresAtMs,
        operation: expectation.operation,
        persistOuterCorrelation: async (correlation, rawBounds) => {
          const bounds = TrustedSignerLaunchBoundsSchema.parse(rawBounds);
          if (bounds.expiresAtMs !== correlation.expiresAtMs) {
            throw new SolanaClientError(
              'INTENT_MISMATCH',
              'Trusted signer outer issuance bounds differ from the exact request.',
            );
          }
          const current = await this.#dependencies.store.assertUnchanged(persisted);
          const writeAtMs = this.#now();
          if (
            writeAtMs < bounds.notBeforeMs ||
            writeAtMs < current.updatedAtMs ||
            writeAtMs >= bounds.expiresAtMs
          ) {
            throw new SolanaClientError(
              'INTENT_MISMATCH',
              'Trusted signer outer issuance clock is outside the exact launch bounds.',
            );
          }
          const next = await updateTransactionWorkflowRecord(
            current,
            { trustedSignerHandoff: correlation },
            writeAtMs,
          );
          await this.#dependencies.store.replace(current, next);
          const persistedAtMs = this.#now();
          if (
            persistedAtMs < writeAtMs ||
            persistedAtMs < bounds.notBeforeMs ||
            persistedAtMs >= bounds.expiresAtMs
          ) {
            throw new SolanaClientError(
              'INTENT_MISMATCH',
              'Trusted signer outer issuance expired while persistence completed.',
            );
          }
          persisted = next;
          return TrustedSignerPersistenceReceiptSchema.parse({ persistedAtMs });
        },
        persistLaunchAttempted: async (correlation, rawBounds) => {
          const bounds = TrustedSignerLaunchBoundsSchema.parse(rawBounds);
          if (bounds.expiresAtMs !== correlation.expiresAtMs) {
            throw new SolanaClientError(
              'INTENT_MISMATCH',
              'Trusted signer launch-marker bounds differ from the exact request.',
            );
          }
          const current = await this.#dependencies.store.assertUnchanged(persisted);
          const writeAtMs = this.#now();
          if (
            writeAtMs < bounds.notBeforeMs ||
            writeAtMs < current.updatedAtMs ||
            writeAtMs >= bounds.expiresAtMs
          ) {
            throw new SolanaClientError(
              'INTENT_MISMATCH',
              'Trusted signer launch-marker clock is outside the exact launch bounds.',
            );
          }
          const next = await updateTransactionWorkflowRecord(
            current,
            { trustedSignerHandoff: correlation },
            writeAtMs,
          );
          await this.#dependencies.store.replace(current, next);
          const persistedAtMs = this.#now();
          if (
            persistedAtMs < writeAtMs ||
            persistedAtMs < bounds.notBeforeMs ||
            persistedAtMs >= bounds.expiresAtMs
          ) {
            throw new SolanaClientError(
              'INTENT_MISMATCH',
              'Trusted signer launch marker expired while persistence completed.',
            );
          }
          persisted = next;
          return TrustedSignerPersistenceReceiptSchema.parse({ persistedAtMs });
        },
        assertBeforeLaunch: async (correlation, request, rawBounds) => {
          const bounds = TrustedSignerLaunchBoundsSchema.parse(rawBounds);
          if (bounds.expiresAtMs !== correlation.expiresAtMs) {
            throw new SolanaClientError(
              'INTENT_MISMATCH',
              'Trusted signer final authorization bounds differ from the exact request.',
            );
          }
          const current = await this.#dependencies.store.assertUnchanged(persisted);
          if (!exactJson(current.trustedSignerHandoff, correlation)) {
            throw new SolanaClientError(
              'INTENT_MISMATCH',
              'Trusted signer launch marker changed before navigation.',
            );
          }
          // Hash and compare the complete transient request before the final
          // live page/action checks. Nothing asynchronous may follow the final
          // outer CAS except the controller's expiry check and tab navigation.
          await assertTrustedSignerRequestMatchesWorkflow({
            rawRequest: request,
            rawCorrelation: correlation,
            expectation: transactionTrustedSignerExpectation(
              current.reviewedTransaction,
              current.authenticatedDocument,
            ),
            signerOrigin: dependency.signerOrigin,
            extensionId: dependency.extensionId,
            requestExpiresAtMs: promptClaim.walletSession.sessionExpiresAtMs,
            resourceExpiresAtMs: current.expiresAtMs,
          });
          const immediateChain = await this.#assertLiveDomain(current.reviewedTransaction);
          await this.#assertFinalizedActionState(
            current,
            'wallet_prompt',
            immediateChain.observedSlot,
          );
          await this.#dependencies.store.assertUnchanged(current);
          await this.#dependencies.assertExecutionContext(
            current.reviewedTransaction,
            'wallet_prompt',
            current.authenticatedDocument,
          );
          await this.#dependencies.store.assertUnchanged(current);
          const authorizedAtMs = this.#now();
          if (
            authorizedAtMs < bounds.notBeforeMs ||
            authorizedAtMs < current.updatedAtMs ||
            authorizedAtMs >= bounds.expiresAtMs
          ) {
            throw new SolanaClientError(
              'INTENT_MISMATCH',
              'Trusted signer final authorization clock is outside the exact launch bounds.',
            );
          }
          return TrustedSignerLaunchAuthorizationReceiptSchema.parse({ authorizedAtMs });
        },
      });
      return requireWorkflow(await this.#dependencies.store.get(input.claimed.workflowId));
    } catch (error) {
      await this.#clearKnownFailedTrustedSignerLaunch(
        input.claimed.workflowId,
        promptClaim.requestId,
      );
      throw error;
    }
  }

  async #acknowledgeTrustedSignerConsumed(
    consumed: TransactionWorkflowRecord,
  ): Promise<TransactionWorkflowRecord> {
    const dependency = this.#dependencies.trustedSignerHandoff;
    const correlation = consumed.trustedSignerHandoff;
    if (
      dependency === undefined ||
      correlation?.phase !== 'consumed_pending_ack' ||
      consumed.signedTransactionBase64 === null
    ) {
      throw new SolanaClientError('INTENT_MISMATCH', 'Trusted signer receipt is not consumable.');
    }
    const expectation = transactionTrustedSignerExpectation(
      consumed.reviewedTransaction,
      consumed.authenticatedDocument,
    );
    const expectedResult = {
      operation: 'signTransaction' as const,
      address: consumed.reviewedTransaction.address,
      signedTransactionBase64: consumed.signedTransactionBase64,
    };
    await dependency.controller.acknowledgeDurablyConsumed({
      correlation,
      ...expectation,
      expectedResult,
      confirmDurablyConsumed: async (expectedCorrelation, result) => {
        const current = await this.#dependencies.store.assertUnchanged(consumed);
        if (
          !exactJson(current.trustedSignerHandoff, expectedCorrelation) ||
          result.operation !== 'signTransaction' ||
          result.address !== current.reviewedTransaction.address ||
          result.signedTransactionBase64 !== current.signedTransactionBase64
        ) {
          throw new SolanaClientError(
            'INTENT_MISMATCH',
            'Durable transaction result differs from its trusted signer receipt.',
          );
        }
        const authenticated = await authenticatePersistedReviewedTransaction(current, {
          semanticRpcUrl: this.#dependencies.rpcUrl,
        });
        if (bytesToBase64(authenticated) !== result.signedTransactionBase64) {
          throw new SolanaClientError(
            'INVALID_SIGNATURE',
            'Durable transaction bytes differ from the trusted signer result.',
          );
        }
        return true;
      },
    });
    const current = await this.#dependencies.store.assertUnchanged(consumed);
    const cleared = await updateTransactionWorkflowRecord(
      current,
      { trustedSignerHandoff: null },
      this.#now(),
    );
    await this.#dependencies.store.replace(current, cleared);
    return cleared;
  }

  async #terminalizeTrustedSignerCancellation(input: {
    launched: TransactionWorkflowRecord;
    cancellation: Readonly<{
      reason: 'USER_REJECTED' | 'WALLET_UNAVAILABLE' | 'WALLET_ERROR';
      cancelledAtMs: number;
      promptStarted: boolean;
    }>;
  }): Promise<never> {
    const dependency = this.#dependencies.trustedSignerHandoff;
    const launchCorrelation = input.launched.trustedSignerHandoff;
    if (dependency === undefined || launchCorrelation?.phase !== 'launch_attempted') {
      throw new SolanaClientError(
        'INTENT_MISMATCH',
        'Trusted signer cancellation lacks a launched receipt.',
      );
    }
    const cancelledCorrelation = markTrustedSignerCancelledPendingAck(
      launchCorrelation,
      input.cancellation,
    );
    const current = await this.#dependencies.store.assertUnchanged(input.launched);
    const cancelled = await updateTransactionWorkflowRecord(
      current,
      {
        walletPromptClaim: null,
        trustedSignerHandoff: cancelledCorrelation,
      },
      this.#now(),
    );
    await this.#dependencies.store.replace(current, cancelled);
    return this.#acknowledgeTrustedSignerCancelled(cancelled);
  }

  async #acknowledgeTrustedSignerCancelled(cancelled: TransactionWorkflowRecord): Promise<never> {
    const dependency = this.#dependencies.trustedSignerHandoff;
    const cancelledCorrelation = cancelled.trustedSignerHandoff;
    if (dependency === undefined || cancelledCorrelation?.phase !== 'cancelled_pending_ack') {
      throw new SolanaClientError(
        'INTENT_MISMATCH',
        'Trusted signer cancellation receipt is unavailable.',
      );
    }
    const cancellation = {
      reason: cancelledCorrelation.reason,
      cancelledAtMs: cancelledCorrelation.cancelledAtMs,
      promptStarted: cancelledCorrelation.promptStarted,
    } as const;
    const expectation = transactionTrustedSignerExpectation(
      cancelled.reviewedTransaction,
      cancelled.authenticatedDocument,
    );
    await dependency.controller.acknowledgeDurablyCancelled({
      correlation: cancelledCorrelation,
      ...expectation,
      cancellation,
      confirmDurablyCancelled: async (expectedCorrelation, confirmedCancellation) => {
        const persisted = await this.#dependencies.store.assertUnchanged(cancelled);
        if (
          !exactJson(persisted.trustedSignerHandoff, expectedCorrelation) ||
          !exactJson(confirmedCancellation, cancellation)
        ) {
          throw new SolanaClientError(
            'INTENT_MISMATCH',
            'Durable cancellation differs from its trusted signer receipt.',
          );
        }
        return true;
      },
    });
    await this.#dependencies.store.removeAfterTrustedSignerCancellation(cancelled);
    throw new SolanaClientError(
      cancellation.reason === 'USER_REJECTED' ? 'USER_CANCELLED' : 'WALLET_ERROR',
      'The trusted wallet request ended without a signature. Build and review a fresh workflow.',
    );
  }

  async #recoverTrustedSigner(
    launched: TransactionWorkflowRecord,
    action: Extract<
      ReturnType<typeof getTransactionOrchestrationAction>,
      { kind: 'request_wallet_signature' }
    >,
  ): Promise<TransactionWorkflowRecord> {
    const dependency = this.#dependencies.trustedSignerHandoff;
    const correlation = launched.trustedSignerHandoff;
    if (dependency === undefined || correlation?.phase !== 'launch_attempted') {
      throw new SolanaClientError('INTENT_MISMATCH', 'Trusted signer launch is unavailable.');
    }
    const expectation = transactionTrustedSignerExpectation(
      launched.reviewedTransaction,
      launched.authenticatedDocument,
    );
    const outcome = await dependency.controller.recoverOutcome({
      correlation,
      ...expectation,
    });
    if (outcome.status === 'cancelled') {
      return this.#terminalizeTrustedSignerCancellation({
        launched,
        cancellation: outcome.cancellation,
      });
    }
    if (outcome.result.operation !== 'signTransaction') {
      throw new SolanaClientError(
        'INTENT_MISMATCH',
        'Trusted signer returned a non-transaction result.',
      );
    }
    const signedBytes = base64ToBytes(outcome.result.signedTransactionBase64);
    assertWalletPreservedTransaction({
      unsignedTransaction: base64ToBytes(launched.reviewedTransaction.transactionBase64),
      signedTransaction: signedBytes,
      kind: launched.reviewedTransaction.transactionKind,
      expectedSigner: launched.reviewedTransaction.address,
    });
    await assertWalletSignatureAuthentic({
      signedTransaction: signedBytes,
      kind: launched.reviewedTransaction.transactionKind,
      expectedSigner: launched.reviewedTransaction.address,
    });
    await validateSignedReviewedTransactionCommand(
      launched.reviewedTransaction,
      signedBytes,
      undefined,
      { rpcUrl: this.#dependencies.rpcUrl },
    );
    const postPromptChain = await this.#assertLiveDomain(launched.reviewedTransaction);
    await this.#dependencies.assertExecutionContext(
      launched.reviewedTransaction,
      'trusted_signer_recovery',
      launched.authenticatedDocument,
    );
    await this.#assertFinalizedActionState(launched, 'post_wallet', postPromptChain.observedSlot);
    const signedTransactionDigest = await digestTransactionBytes(signedBytes);
    const current = await this.#dependencies.store.assertUnchanged(launched);
    const signature = extractReviewedTransactionSignature(signedBytes, current.reviewedTransaction);
    const orchestration = reduceTransactionOrchestration(current.orchestration, {
      type: 'wallet_signed',
      unsignedTransactionDigest: action.unsignedTransactionDigest,
      recentBlockhash: action.recentBlockhash,
      signedTransactionDigest,
      signature,
    });
    const consumedCorrelation = markTrustedSignerConsumedPendingAck(correlation, this.#now());
    const consumed = await updateTransactionWorkflowRecord(
      current,
      {
        orchestration,
        signedTransactionBase64: bytesToBase64(signedBytes),
        walletPromptClaim: null,
        trustedSignerHandoff: consumedCorrelation,
      },
      this.#now(),
    );
    await this.#dependencies.assertExecutionContext(
      launched.reviewedTransaction,
      'trusted_signer_recovery',
      launched.authenticatedDocument,
    );
    await this.#dependencies.store.replace(current, consumed);
    return this.#acknowledgeTrustedSignerConsumed(consumed);
  }

  async sign(
    workflowId: string,
    walletSession?: AuthenticatedWalletSessionPrelaunchSnapshot,
  ): Promise<TransactionWorkflowRecord> {
    let capturedWalletSession: AuthenticatedWalletSessionPrelaunchSnapshot | undefined;
    try {
      capturedWalletSession =
        walletSession === undefined ? undefined : structuredClone(walletSession);
    } catch (cause) {
      throw new SolanaClientError(
        'INTENT_MISMATCH',
        'Authenticated wallet session input could not be captured safely.',
        cause,
      );
    }
    return this.#serial.run(workflowId, async () => {
      let record = requireWorkflow(await this.#dependencies.store.get(workflowId));
      let action = getTransactionOrchestrationAction(record.orchestration);
      if (this.#dependencies.trustedSignerHandoff !== undefined) {
        if (record.trustedSignerHandoff?.phase === 'consumed_pending_ack') {
          return this.#acknowledgeTrustedSignerConsumed(record);
        }
        if (record.trustedSignerHandoff?.phase === 'cancelled_pending_ack') {
          return this.#acknowledgeTrustedSignerCancelled(record);
        }
        if (record.trustedSignerHandoff?.phase === 'launch_attempted') {
          if (action.kind !== 'request_wallet_signature') {
            throw new SolanaClientError(
              'INTENT_MISMATCH',
              'Launched trusted signer differs from workflow orchestration.',
            );
          }
          return this.#recoverTrustedSigner(record, action);
        }
        if (record.trustedSignerHandoff?.phase === 'issued') {
          throw new SolanaClientError(
            'INTENT_MISMATCH',
            'An issued trusted signer request must be explicitly acknowledged and abandoned.',
          );
        }
      }

      if (
        action.kind !== 'request_wallet_signature' ||
        record.walletPromptClaim !== null ||
        record.trustedSignerHandoff !== null
      ) {
        throw new SolanaClientError(
          'INTENT_MISMATCH',
          'Workflow is not available for a new explicit wallet prompt.',
        );
      }
      assertEconomicActionsEnabled(this.#dependencies.economicActionsEnabled);
      const prePromptChain = await this.#assertLiveDomain(record.reviewedTransaction);
      record = await this.#observeBlockHeight(record);
      action = getTransactionOrchestrationAction(record.orchestration);
      if (action.kind !== 'request_wallet_signature') {
        throw new SolanaClientError(
          'BLOCKHASH_EXPIRED',
          'Transaction expired before the wallet prompt.',
        );
      }
      await validateReviewedTransactionCommand(record.reviewedTransaction, undefined, {
        rpcUrl: this.#dependencies.rpcUrl,
      });

      if (capturedWalletSession === undefined) {
        throw new SolanaClientError(
          'INTENT_MISMATCH',
          'A current exact-bound authenticated wallet session is required before prompting.',
        );
      }
      const requestedAtMs = this.#now();
      const claim = createTransactionWalletPromptPrelaunchClaim({
        record,
        requestId: crypto.randomUUID(),
        requestedAtMs,
        walletSession: capturedWalletSession,
      });
      const claimed = await updateTransactionWorkflowRecord(
        record,
        { walletPromptClaim: claim },
        requestedAtMs,
      );
      await this.#dependencies.store.replace(record, claimed);

      if (this.#dependencies.trustedSignerHandoff !== undefined) {
        return this.#launchTrustedSigner({
          claimed,
          prePromptObservedSlot: prePromptChain.observedSlot,
        });
      }

      let response: { signedTransactionBase64: string };
      let walletInvocationStarted = false;
      try {
        await this.#dependencies.store.assertUnchanged(claimed);
        await this.#dependencies.assertExecutionContext(
          claimed.reviewedTransaction,
          'wallet_prompt',
          claimed.authenticatedDocument,
        );
        await this.#assertFinalizedActionState(
          claimed,
          'wallet_prompt',
          prePromptChain.observedSlot,
        );
        await this.#dependencies.store.assertUnchanged(claimed);
        // Action-state RPC can outlive the reviewed page document. Recheck the
        // exact background-authenticated document immediately before invoking
        // the trusted signer.
        await this.#dependencies.assertExecutionContext(
          claimed.reviewedTransaction,
          'wallet_prompt',
          claimed.authenticatedDocument,
        );
        response = await this.#dependencies.requestWalletSignature(
          claimed.reviewedTransaction,
          claimed.authenticatedDocument,
          () => {
            walletInvocationStarted = true;
          },
          async () => {
            const current = await this.#dependencies.store.assertUnchanged(claimed);
            const immediateChain = await this.#assertLiveDomain(current.reviewedTransaction);
            await this.#assertFinalizedActionState(
              current,
              'wallet_prompt',
              immediateChain.observedSlot,
            );
            await this.#dependencies.store.assertUnchanged(claimed);
            await this.#dependencies.assertExecutionContext(
              current.reviewedTransaction,
              'wallet_prompt',
              current.authenticatedDocument,
            );
          },
        );
      } catch (error) {
        if (!walletInvocationStarted) await this.#clearKnownFailedWalletPrompt(claimed);
        throw error;
      }

      // Once the trusted transport was invoked, every failure below is
      // ambiguous with respect to a real wallet prompt. Nothing clears the
      // persisted claim; only a separate explicit ACK may do that.
      const signedBytes = base64ToBytes(response.signedTransactionBase64);
      const unsignedBytes = base64ToBytes(claimed.reviewedTransaction.transactionBase64);
      assertWalletPreservedTransaction({
        unsignedTransaction: unsignedBytes,
        signedTransaction: signedBytes,
        kind: claimed.reviewedTransaction.transactionKind,
        expectedSigner: claimed.reviewedTransaction.address,
      });
      await assertWalletSignatureAuthentic({
        signedTransaction: signedBytes,
        kind: claimed.reviewedTransaction.transactionKind,
        expectedSigner: claimed.reviewedTransaction.address,
      });
      await validateSignedReviewedTransactionCommand(
        claimed.reviewedTransaction,
        signedBytes,
        undefined,
        { rpcUrl: this.#dependencies.rpcUrl },
      );
      // A wallet prompt can last long enough for the RPC/API/config domain to
      // change. Re-observe it before accepting any returned bytes.
      const postPromptChain = await this.#assertLiveDomain(claimed.reviewedTransaction);
      await this.#dependencies.assertExecutionContext(
        claimed.reviewedTransaction,
        'post_wallet',
        claimed.authenticatedDocument,
      );
      await this.#assertFinalizedActionState(claimed, 'post_wallet', postPromptChain.observedSlot);
      const signedTransactionDigest = await digestTransactionBytes(signedBytes);
      const current = await this.#dependencies.store.assertUnchanged(claimed);
      const signature = extractReviewedTransactionSignature(
        signedBytes,
        current.reviewedTransaction,
      );
      const orchestration = reduceTransactionOrchestration(current.orchestration, {
        type: 'wallet_signed',
        unsignedTransactionDigest: action.unsignedTransactionDigest,
        recentBlockhash: action.recentBlockhash,
        signedTransactionDigest,
        signature,
      });
      const next = await updateTransactionWorkflowRecord(
        current,
        {
          orchestration,
          signedTransactionBase64: bytesToBase64(signedBytes),
          walletPromptClaim: null,
        },
        this.#now(),
      );
      // Finalized post-prompt state validation and record construction are
      // awaited. Recheck the exact document/session once more before accepting
      // the signed bytes and clearing the ambiguous prompt claim.
      await this.#dependencies.assertExecutionContext(
        claimed.reviewedTransaction,
        'post_wallet',
        claimed.authenticatedDocument,
      );
      // Persist authenticated signed bytes and awaiting_send before any send.
      await this.#dependencies.store.replace(current, next);
      return next;
    });
  }

  async #authenticatePersistedSignedBytes(record: TransactionWorkflowRecord): Promise<Uint8Array> {
    return authenticatePersistedReviewedTransaction(record);
  }

  async #validatePersistedSignedBytesForSend(
    record: TransactionWorkflowRecord,
  ): Promise<Uint8Array> {
    const signedBytes = await this.#authenticatePersistedSignedBytes(record);
    await validateSignedReviewedTransactionCommand(
      record.reviewedTransaction,
      signedBytes,
      undefined,
      { rpcUrl: this.#dependencies.rpcUrl },
    );
    return signedBytes;
  }

  async #pollCurrent(record: TransactionWorkflowRecord): Promise<TransactionWorkflowRecord> {
    let current = record;
    if (current.orchestration.phase === 'awaiting_send' && current.sendClaim !== null) {
      const orchestration = reduceTransactionOrchestration(current.orchestration, {
        type: 'send_result',
        signedTransactionDigest: current.sendClaim.signedTransactionDigest,
        signature: current.sendClaim.signature,
        outcome: 'ambiguous',
      });
      const confirming = await updateTransactionWorkflowRecord(
        current,
        { orchestration, sendClaim: null },
        this.#now(),
      );
      await this.#dependencies.store.replace(current, confirming);
      current = confirming;
    }
    const action = getTransactionOrchestrationAction(current.orchestration);
    if (action.kind !== 'poll_finalized_signature') {
      throw new SolanaClientError(
        'INTENT_MISMATCH',
        'Workflow has no ambiguous or accepted signature to observe.',
      );
    }
    // Observation authenticates only the exact attempted bytes/signature. It
    // must remain possible after offer expiry or live ALT/config mutation and
    // can never authorize a new send.
    await this.#authenticatePersistedSignedBytes(current);
    const unchanged = await this.#dependencies.store.assertUnchanged(current);
    const observation = await (
      this.#dependencies.getSignatureObservation ?? getFinalizedSignatureObservation
    )({
      rpcUrl: this.#dependencies.rpcUrl,
      signature: action.signature,
      recentBlockhash: unchanged.orchestration.recentBlockhash,
      lastValidBlockHeight: unchanged.orchestration.lastValidBlockHeight,
    });
    const orchestration = reduceTransactionOrchestration(unchanged.orchestration, {
      type: 'confirmation_observed',
      signature: action.signature,
      blockHeight: observation.observedBlockHeight,
      status: observation.status,
      ...(observation.code === undefined ? {} : { code: observation.code }),
    });
    const next = await updateTransactionWorkflowRecord(
      unchanged,
      { orchestration, sendClaim: null },
      this.#now(),
    );
    await this.#dependencies.store.replace(unchanged, next);
    return this.#reconcileAltAfterObservation(next, observation);
  }

  async #reconcileAltAfterObservation(
    record: TransactionWorkflowRecord,
    transactionObservation: FinalizedSignatureObservation,
  ): Promise<TransactionWorkflowRecord> {
    if (
      record.reviewedTransaction.review.action !== 'alt_lifecycle' ||
      record.altLifecycleState === null
    ) {
      return record;
    }
    const tableAddress = record.reviewedTransaction.review.plan.tableAddress;
    let lifecycle = record.altLifecycleState;
    if (
      record.orchestration.phase === 'needs_rebuild' &&
      transactionObservation.status === 'not_found'
    ) {
      // An absent, expired create must use a fresh finalized recentSlot and a
      // newly reviewed plan/table address. Existing-table steps can safely
      // reconcile the same plan after the old signature is proven absent.
      if (record.reviewedTransaction.review.stepIndex === 0) return record;
      if (lifecycle.inFlight !== null) {
        lifecycle = clearAddressLookupTableLifecycleSubmission(
          lifecycle,
          lifecycle.inFlight.signature,
        );
      }
    } else if (record.orchestration.phase !== 'finalized') {
      return record;
    }
    const current = await this.#dependencies.store.assertUnchanged(record);
    const observation = await (
      this.#dependencies.getAltObservation ?? getFinalizedAddressLookupTableObservation
    )({
      rpcUrl: this.#dependencies.rpcUrl,
      tableAddress,
    });
    const reconciliation = reconcileAddressLookupTableLifecycle(lifecycle, observation);
    const next = await updateTransactionWorkflowRecord(
      current,
      { altLifecycleState: reconciliation.state },
      this.#now(),
    );
    await this.#dependencies.store.replace(current, next);
    return next;
  }

  async #resumeAttemptedSignatureObservation(
    record: TransactionWorkflowRecord,
  ): Promise<TransactionWorkflowRecord> {
    if (
      record.orchestration.phase !== 'awaiting_send' ||
      record.orchestration.sendAttempts < 1 ||
      record.sendClaim !== null
    ) {
      throw new SolanaClientError(
        'INTENT_MISMATCH',
        'Workflow has no attempted exact signature to recover.',
      );
    }
    const current = await this.#dependencies.store.assertUnchanged(record);
    const orchestration = parseTransactionOrchestrationState({
      ...current.orchestration,
      phase: 'confirming',
      confirmationStatus: 'not_found',
      failure: null,
    });
    const confirming = await updateTransactionWorkflowRecord(
      current,
      { orchestration },
      this.#now(),
    );
    await this.#dependencies.store.replace(current, confirming);
    return this.#pollCurrent(confirming);
  }

  async send(workflowId: string): Promise<TransactionWorkflowRecord> {
    return this.#serial.run(workflowId, async () => {
      let record = requireWorkflow(await this.#dependencies.store.get(workflowId));
      if (record.sendClaim !== null || record.orchestration.phase === 'confirming') {
        // Crash/ambiguous recovery always polls first; it never re-prompts and
        // never sends different bytes.
        await this.#dependencies.assertExecutionContext(
          record.reviewedTransaction,
          'recovery_observe',
          record.authenticatedDocument,
        );
        return this.#pollCurrent(record);
      }
      if (record.orchestration.phase === 'awaiting_send' && record.orchestration.sendAttempts > 0) {
        // A prior provisional absence never authorizes height-only expiry or a
        // resend. Poll the exact signature first so a transaction that landed
        // between reads is finalized instead of incorrectly rebuilt.
        await this.#dependencies.assertExecutionContext(
          record.reviewedTransaction,
          'recovery_observe',
          record.authenticatedDocument,
        );
        return this.#resumeAttemptedSignatureObservation(record);
      }
      await this.#dependencies.assertExecutionContext(
        record.reviewedTransaction,
        'send',
        record.authenticatedDocument,
      );
      assertEconomicActionsEnabled(this.#dependencies.economicActionsEnabled);
      let action = getTransactionOrchestrationAction(record.orchestration);
      if (action.kind !== 'send_exact_signed_transaction') {
        throw new SolanaClientError('INTENT_MISMATCH', 'Workflow is not awaiting an exact send.');
      }
      record = await this.#observeBlockHeight(record);
      action = getTransactionOrchestrationAction(record.orchestration);
      if (action.kind !== 'send_exact_signed_transaction') return record;
      const signedBytes = await this.#validatePersistedSignedBytesForSend(record);
      const chain = await this.#assertLiveDomain(record.reviewedTransaction);

      let altLifecycleState = record.altLifecycleState;
      if (
        record.reviewedTransaction.review.action === 'alt_lifecycle' &&
        altLifecycleState !== null &&
        altLifecycleState.inFlight === null
      ) {
        altLifecycleState = recordAddressLookupTableLifecycleSubmission(altLifecycleState, {
          stepIndex: record.reviewedTransaction.review.stepIndex,
          signature: action.signature,
          submittedAtSlot: chain.observedSlot,
        });
      }
      const claimed = await updateTransactionWorkflowRecord(
        record,
        {
          sendClaim: {
            generation: record.orchestration.generation,
            signedTransactionDigest: action.signedTransactionDigest,
            signature: action.signature,
            requestedAtMs: this.#now(),
          },
          ...(altLifecycleState === null ? {} : { altLifecycleState }),
        },
        this.#now(),
      );
      await this.#dependencies.store.replace(record, claimed);
      await this.#dependencies.store.assertUnchanged(claimed);

      let outcome: 'accepted' | 'ambiguous' = 'accepted';
      let sendInvocationStarted = false;
      try {
        await this.#dependencies.assertExecutionContext(
          claimed.reviewedTransaction,
          'send',
          claimed.authenticatedDocument,
        );
        await this.#dependencies.store.assertUnchanged(claimed);
        // Re-observe the complete finalized ProtocolConfig and action state after
        // the page/session check, then compare storage once more before the exact
        // signed bytes enter sendRawTransaction.
        const finalChain = await this.#assertLiveDomain(claimed.reviewedTransaction);
        const finalActionSlot = await this.#assertFinalizedActionState(
          claimed,
          'send',
          finalChain.observedSlot,
        );
        await this.#dependencies.store.assertUnchanged(claimed);
        // Domain/action observations are asynchronous. Recheck the exact page,
        // document epoch, and trusted session immediately before the network
        // side effect.
        await this.#dependencies.assertExecutionContext(
          claimed.reviewedTransaction,
          'send',
          claimed.authenticatedDocument,
        );
        if (this.#now() >= claimed.expiresAtMs) {
          throw new SolanaClientError(
            'BLOCKHASH_EXPIRED',
            'Reviewed transaction expired during final send authorization.',
          );
        }
        sendInvocationStarted = true;
        try {
          const returnedSignature = await (this.#dependencies.send ?? sendExactSignedTransaction)({
            rpcUrl: this.#dependencies.rpcUrl,
            transaction: signedBytes,
            minContextSlot: finalActionSlot,
          });
          if (returnedSignature !== action.signature) outcome = 'ambiguous';
        } catch {
          // Once sendRawTransaction is invoked, transport/RPC errors are
          // ambiguous. Persist confirming and poll the authenticated signature.
          outcome = 'ambiguous';
        }
      } catch (cause) {
        if (!sendInvocationStarted) {
          const current = await this.#dependencies.store.assertUnchanged(claimed);
          if (this.#now() >= current.expiresAtMs) {
            // An expired, never-invoked review cannot return to awaiting_send;
            // remove it rather than persisting a fictitious ambiguous attempt.
            await this.#dependencies.store.remove(current.workflowId);
            throw cause;
          }
          let clearedAltLifecycleState = current.altLifecycleState;
          if (
            clearedAltLifecycleState?.inFlight !== null &&
            clearedAltLifecycleState?.inFlight.signature === action.signature
          ) {
            clearedAltLifecycleState = clearAddressLookupTableLifecycleSubmission(
              clearedAltLifecycleState,
              action.signature,
            );
          }
          const released = await updateTransactionWorkflowRecord(
            current,
            {
              sendClaim: null,
              ...(clearedAltLifecycleState === null
                ? {}
                : { altLifecycleState: clearedAltLifecycleState }),
            },
            this.#now(),
          );
          await this.#dependencies.store.replace(current, released);
        }
        throw cause;
      }
      const current = await this.#dependencies.store.assertUnchanged(claimed);
      const orchestration = reduceTransactionOrchestration(current.orchestration, {
        type: 'send_result',
        signedTransactionDigest: action.signedTransactionDigest,
        signature: action.signature,
        outcome,
      });
      const next = await updateTransactionWorkflowRecord(
        current,
        { orchestration, sendClaim: null },
        this.#now(),
      );
      await this.#dependencies.store.replace(current, next);
      return next;
    });
  }

  async observe(workflowId: string): Promise<TransactionWorkflowRecord> {
    return this.#serial.run(workflowId, async () => {
      const record = requireWorkflow(await this.#dependencies.store.get(workflowId));
      const observationOnly =
        record.sendClaim !== null ||
        record.orchestration.phase === 'confirming' ||
        record.orchestration.sendAttempts > 0 ||
        ['finalized', 'failed', 'needs_rebuild'].includes(record.orchestration.phase);
      await this.#dependencies.assertExecutionContext(
        record.reviewedTransaction,
        observationOnly ? 'recovery_observe' : 'observe',
        record.authenticatedDocument,
      );
      if (
        record.orchestration.phase === 'failed' ||
        record.orchestration.phase === 'needs_rebuild'
      ) {
        return record;
      }
      if (
        record.orchestration.phase === 'finalized' &&
        record.reviewedTransaction.review.action === 'alt_lifecycle'
      ) {
        return this.#reconcileAltAfterObservation(record, {
          observedBlockHeight: record.orchestration.currentBlockHeight ?? '0',
          observedSlot: record.altLifecycleState?.lastObservedSlot ?? 0,
          status: 'finalized',
        });
      }
      if (record.orchestration.phase === 'finalized') return record;
      if (record.orchestration.phase === 'awaiting_send' && record.orchestration.sendAttempts > 0) {
        return this.#resumeAttemptedSignatureObservation(record);
      }
      return this.#pollCurrent(record);
    });
  }
}
