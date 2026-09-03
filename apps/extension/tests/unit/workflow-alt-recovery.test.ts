import { base64ToBytes, bytesToBase64, encodeBase58, encodeCanonicalOffer } from '@desk/domain';
import {
  AllowlistKind,
  buildDeterministicLegacyTransaction,
  CLASSIC_TOKEN_PROGRAM_ID,
  createAddressLookupTableLifecycleState,
  deriveOfferCreationAtomicFillLookupAddresses,
  planFrozenAddressLookupTableLifecycle,
  serializeFrozenAddressLookupTableLifecyclePlan,
  type AddressLookupTableLifecycleObservation,
} from '@desk/solana-client';
import { Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';

import type { ReviewedTransactionCommand } from '../../src/bridge/reviewed-signing';
import type { AuthenticatedWalletSessionPrelaunchSnapshot } from '../../src/bridge/authenticated-wallet-session';
import { WalletContextBindingSchema } from '../../src/bridge/wallet-session';
import { TransactionWorkflowExecutor } from '../../src/transactions/workflow-execution';
import {
  TransactionWorkflowStore,
  type TransactionWorkflowStorage,
} from '../../src/transactions/workflow-store';

const key = (byte: number) => new PublicKey(new Uint8Array(32).fill(byte));
const NOW_MS = 1_800_000_000_000;
const AUTHENTICATED_DOCUMENT = {
  documentId: 'document-a',
  documentEpoch: 'document-a',
} as const;

class MemoryStorage implements TransactionWorkflowStorage {
  readonly values = new Map<string, unknown>();

  async get(keyName: string): Promise<Record<string, unknown>> {
    return this.values.has(keyName) ? { [keyName]: structuredClone(this.values.get(keyName)) } : {};
  }

  async set(items: Record<string, unknown>): Promise<void> {
    for (const [keyName, value] of Object.entries(items)) {
      this.values.set(keyName, structuredClone(value));
    }
  }

  async remove(keyName: string): Promise<void> {
    this.values.delete(keyName);
  }
}

async function altFixture(input: {
  kind: 'create' | 'extend' | 'freeze';
  recentSlot?: number;
  observedSlot?: number;
}) {
  const maker = Keypair.generate();
  const programId = key(2).toBase58();
  const clusterGenesisHash = key(1).toBase58();
  const targetMint = key(4).toBase58();
  const giveMint = key(5).toBase58();
  const source = key(20).toBase58();
  const targetNftAllowlist = { kind: AllowlistKind.Mint, key: targetMint } as const;
  const giveNfts = [
    {
      source,
      mint: giveMint,
      allowlist: { kind: AllowlistKind.Mint, key: giveMint } as const,
    },
  ];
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
        tokenProgram: CLASSIC_TOKEN_PROGRAM_ID.toBase58(),
        amount: '1',
      },
    ],
    give: [
      {
        type: 'nft',
        mint: giveMint,
        tokenProgram: CLASSIC_TOKEN_PROGRAM_ID.toBase58(),
        amount: '1',
      },
    ],
    expiryUnix: '2000000000',
    nonce: '7',
    salt: 'ab'.repeat(32),
  });
  const addresses = await deriveOfferCreationAtomicFillLookupAddresses({
    programId,
    expectedClusterGenesisHash: clusterGenesisHash,
    canonicalOffer,
    targetNftAllowlist,
    giveNfts,
  });
  const plan = planFrozenAddressLookupTableLifecycle({
    authority: maker.publicKey,
    payer: maker.publicKey,
    recentSlot: input.recentSlot ?? 100,
    makerKnownAddresses: addresses,
  });
  const stepIndex =
    input.kind === 'create' ? 0 : input.kind === 'extend' ? 1 : plan.steps.length - 1;
  const step = plan.steps[stepIndex]!;
  const recentBlockhash = key(11).toBase58();
  const built = buildDeterministicLegacyTransaction({
    payer: maker.publicKey,
    recentBlockhash,
    instructions: step.instructions,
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
      action: 'alt_lifecycle',
      payer: maker.publicKey.toBase58(),
      recentBlockhash,
      expectedClusterGenesisHash: clusterGenesisHash,
      programId,
      canonicalOfferBase64: bytesToBase64(canonicalOffer),
      targetNftAllowlist,
      giveNfts,
      plan: {
        ...serializeFrozenAddressLookupTableLifecyclePlan(plan),
        addresses: plan.addresses.map((address) => address.toBase58()),
      },
      stepIndex,
    },
  };
  const observedSlot = input.observedSlot ?? 100;
  const observation: AddressLookupTableLifecycleObservation =
    input.kind === 'create'
      ? { kind: 'missing', observedSlot }
      : {
          kind: 'present',
          observedSlot,
          tableAddress: plan.tableAddress.toBase58(),
          addresses:
            input.kind === 'extend' ? [] : plan.addresses.map((address) => address.toBase58()),
          authority: maker.publicKey.toBase58(),
          active: true,
          lastExtendedSlot: input.kind === 'extend' ? 0 : 90,
          lastExtendedSlotStartIndex: 0,
        };
  const storage = new MemoryStorage();
  const store = new TransactionWorkflowStore(storage, () => NOW_MS);
  const executor = new TransactionWorkflowExecutor({
    store,
    rpcUrl: 'http://127.0.0.1:8899',
    configuredProgramId: programId,
    configuredChain: 'solana:localnet',
    economicActionsEnabled: () => true,
    assertExecutionContext: async () => undefined,
    assertFinalizedActionState: async (_command, _phase, minContextSlot) => ({
      observedSlot: minContextSlot,
    }),
    now: () => NOW_MS,
    getApiProtocolDomain: async () => ({
      cluster: 'localnet',
      clusterGenesisHash,
      programId,
      usdcMint: key(7).toBase58(),
      allowedTokenPrograms: [CLASSIC_TOKEN_PROGRAM_ID.toBase58()],
      finality: 'finalized',
      feeBps: 0,
      maxGiveNfts: 2,
    }),
    getChainDomain: async () => ({
      genesisHash: clusterGenesisHash,
      programId,
      protocolConfigAddress: key(30).toBase58(),
      protocolConfigAdmin: key(31).toBase58(),
      protocolConfigPaused: false,
      protocolConfigFeeBps: 0,
      protocolConfigUsdcMint: key(7).toBase58(),
      protocolConfigGenesisHash: clusterGenesisHash,
      protocolConfigAllowedTokenPrograms: [CLASSIC_TOKEN_PROGRAM_ID.toBase58()],
      protocolConfigMaxGiveNfts: 2,
      protocolConfigBump: 255,
      observedSlot: 100,
    }),
    getBlockHeight: async () => '10',
    getAltObservation: async () => observation,
    simulate: async () => ({ observedSlot: 101, unitsConsumed: 100 }),
    requestWalletSignature: async (
      reviewedCommand,
      _authenticatedDocument,
      onWalletInvocationStarted,
    ) => {
      onWalletInvocationStarted();
      const transaction = VersionedTransaction.deserialize(
        base64ToBytes(reviewedCommand.transactionBase64),
      );
      transaction.sign([maker]);
      return { signedTransactionBase64: bytesToBase64(transaction.serialize()) };
    },
    send: async ({ transaction }) =>
      encodeBase58(VersionedTransaction.deserialize(transaction).signatures[0]!),
    getSignatureObservation: async () => ({
      observedBlockHeight: '51',
      observedSlot: 151,
      status: 'not_found',
    }),
  });
  const walletSession: AuthenticatedWalletSessionPrelaunchSnapshot = {
    confirmationId: '11111111-1111-4111-8111-111111111111',
    revision: 1,
    address: command.address,
    sidePanelDocumentId: 'side-panel-document',
    binding: WalletContextBindingSchema.parse({
      tabId: command.tabId,
      origin: command.origin,
      routeKey: command.routeKey,
      targetMint: command.targetMint,
      chain: command.chain,
    }),
    authenticatedDocument: AUTHENTICATED_DOCUMENT,
    prelaunchVerifiedAtMs: NOW_MS,
    sessionExpiresAtMs: NOW_MS + 15 * 60_000,
  };
  return {
    command,
    executor,
    walletSession,
    initialState: createAddressLookupTableLifecycleState(plan),
    plan,
    workflowId: `alt:${input.kind}`,
  };
}

async function prepareAlt(value: Awaited<ReturnType<typeof altFixture>>) {
  return value.executor.prepare({
    workflowId: value.workflowId,
    reviewedTransaction: value.command,
    authenticatedDocument: AUTHENTICATED_DOCUMENT,
    lastValidBlockHeight: '50',
    expiresAtMs: NOW_MS + 60 * 60_000,
    altLifecycleState: value.initialState,
  });
}

describe('ALT workflow recovery', () => {
  it('rejects a missing-table create plan whose deterministic recentSlot is stale', async () => {
    const value = await altFixture({ kind: 'create', recentSlot: 1, observedSlot: 200 });
    await expect(prepareAlt(value)).rejects.toMatchObject({ code: 'BLOCKHASH_EXPIRED' });
  });

  it('keeps an expired absent create in-flight and requires a fresh plan/table review', async () => {
    const value = await altFixture({ kind: 'create' });
    await prepareAlt(value);
    await value.executor.simulate(value.workflowId);
    await value.executor.sign(value.workflowId, value.walletSession);
    await value.executor.send(value.workflowId);
    const terminal = await value.executor.observe(value.workflowId);
    expect(terminal.orchestration.phase).toBe('needs_rebuild');
    expect(terminal.altLifecycleState).toMatchObject({
      status: 'waiting_for_finalization',
      inFlight: { stepIndex: 0 },
    });
  });

  it.each(['extend', 'freeze'] as const)(
    'clears proven-absent expired %s submission and reconciles the existing immutable plan',
    async (kind) => {
      const value = await altFixture({ kind });
      await prepareAlt(value);
      await value.executor.simulate(value.workflowId);
      await value.executor.sign(value.workflowId, value.walletSession);
      await value.executor.send(value.workflowId);
      const terminal = await value.executor.observe(value.workflowId);
      expect(terminal.orchestration.phase).toBe('needs_rebuild');
      expect(terminal.altLifecycleState).toMatchObject({
        status: kind === 'extend' ? 'extend_required' : 'freeze_required',
        inFlight: null,
      });
      expect(terminal.altLifecycleState?.plan.tableAddress).toBe(
        value.plan.tableAddress.toBase58(),
      );
    },
  );
});
