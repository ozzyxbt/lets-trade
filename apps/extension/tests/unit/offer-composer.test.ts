import { AllowlistKind, CLASSIC_TOKEN_PROGRAM_ID } from '@desk/solana-client';
import { PublicKey } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';

import {
  expiryFromTtl,
  parseOptionalTokenAmount,
  retainWithinCodePointLimit,
  type ComposerAmountError,
} from '../../src/features/compose/amount';
import { prepareOfferDraft } from '../../src/features/compose/offer-draft';
import {
  prepareMakerWorkflowReview,
  prepareNextMakerAltStepReview,
} from '../../src/features/compose/maker-workflow-review';
import { assertMvpZeroPriorityFee } from '../../src/features/offers/fill-review';

const key = (byte: number) => new PublicKey(new Uint8Array(32).fill(byte)).toBase58();

describe('exact composer amount and expiry parsing', () => {
  it('limits notes by Unicode code points rather than UTF-16 code units', () => {
    const exact = '🪪'.repeat(140);
    expect(retainWithinCodePointLimit('', exact, 140)).toBe(exact);
    expect(retainWithinCodePointLimit(exact, `${exact}🪪`, 140)).toBe(exact);
  });

  it('rejects a nonzero priority price until total SOL fees can be reviewed exactly', () => {
    expect(assertMvpZeroPriorityFee(undefined)).toBe(0n);
    expect(assertMvpZeroPriorityFee(0n)).toBe(0n);
    expect(() => assertMvpZeroPriorityFee(1n)).toThrow(/zero compute-unit price/);
  });

  it('parses decimal text to exact base units without number coercion', () => {
    expect(parseOptionalTokenAmount('', 6)).toBeUndefined();
    expect(parseOptionalTokenAmount('1.000001', 6)).toBe('1000001');
    expect(parseOptionalTokenAmount('9007199254.740993', 6)).toBe('9007199254740993');
  });

  it('rejects zero, exponent notation, excess precision and u64 overflow', () => {
    for (const [value, code] of [
      ['0', 'AMOUNT_ZERO'],
      ['1e3', 'AMOUNT_FORMAT'],
      ['0.0000001', 'AMOUNT_PRECISION'],
      ['18446744073709.551616', 'AMOUNT_OVERFLOW'],
    ] as const) {
      expect(() => parseOptionalTokenAmount(value, 6)).toThrowError(
        expect.objectContaining<Partial<ComposerAmountError>>({ code }),
      );
    }
  });

  it('derives expiry from chain time and applies the configured TTL ceiling', () => {
    expect(expiryFromTtl({ nowUnix: 1_000n, ttlSeconds: 3_600n, maxTtlSeconds: 7_200 })).toBe(
      '4600',
    );
    expect(() =>
      expiryFromTtl({ nowUnix: 1_000n, ttlSeconds: 7_201n, maxTtlSeconds: 7_200 }),
    ).toThrow(/between 1 and 7200/);
  });
});

describe('canonical maker offer preparation', () => {
  it('requires maker NFTs, canonicalizes order, and binds approvals plus a frozen ALT plan', async () => {
    const firstMint = key(6);
    const secondMint = key(8);
    const prepared = await prepareOfferDraft({
      clusterGenesisHash: key(1),
      programId: key(2),
      maker: key(3),
      targetMint: key(4),
      targetAllowlist: { kind: AllowlistKind.Mint, key: key(4) },
      makerStateExists: false,
      nonce: '7',
      saltHex: 'ab'.repeat(32),
      expiryUnix: '2147483647',
      giveNfts: [
        {
          mint: secondMint,
          source: key(22),
          allowlist: { kind: AllowlistKind.VerifiedCollection, key: key(42) },
        },
        {
          mint: firstMint,
          source: key(21),
          allowlist: { kind: AllowlistKind.Mint, key: firstMint },
        },
      ],
      usdc: { mint: key(10), source: key(23), decimals: 6, amountBaseUnits: '9007199254740993' },
      recentFinalizedSlot: 120,
    });

    expect(prepared.canonical.give.map((leg) => leg.mint)).toEqual([
      firstMint,
      secondMint,
      key(10),
    ]);
    expect(prepared.sourceAccounts.giveNfts).toEqual([
      { mint: firstMint, tokenAccount: key(21) },
      { mint: secondMint, tokenAccount: key(22) },
    ]);
    expect(prepared.reviewedCreate.instructions).toHaveLength(4);
    expect(prepared.lookupTablePlan.tableAddress).toBe(prepared.lookupTableSnapshot.address);
    expect(prepared.lookupTablePlan.addresses).toEqual(prepared.lookupTableSnapshot.addresses);
    expect(prepared.lookupTableLifecycle.status).toBe('reconciling');
    expect(prepared.offerHashHex).toMatch(/^[0-9a-f]{64}$/);
    expect(prepared.canonical.get[0].tokenProgram).toBe(CLASSIC_TOKEN_PROGRAM_ID.toBase58());

    const workflow = await prepareMakerWorkflowReview({
      prepared,
      config: {
        chain: 'solana',
        cluster: 'localnet',
        clusterGenesisHash: key(1),
        programId: key(2),
        usdcMint: key(10),
        allowedTokenPrograms: [CLASSIC_TOKEN_PROGRAM_ID.toBase58()],
        maxGiveNfts: 2,
        maxOfferTtlSeconds: 604_800,
        feeBps: 0,
        commitment: 'finalized',
        finality: 'finalized',
      },
      wallet: {
        tabId: 5,
        origin: 'https://collectorcrypt.com',
        routeKey: 'https://collectorcrypt.com/assets/solana/test',
        targetMint: key(4),
        address: key(3),
        chain: 'solana:localnet',
      },
      rpcUrl: 'http://127.0.0.1:8899',
      fetch: async () =>
        new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            result: {
              context: { slot: 121 },
              value: { blockhash: key(50), lastValidBlockHeight: 900 },
            },
          }),
        ),
    });
    expect(workflow.createPrep.reviewedTransaction.review.action).toBe('create_prep');
    expect(workflow.firstAltStep.reviewedTransaction.review.action).toBe('alt_lifecycle');
    expect(workflow.firstAltStep.stepIndex).toBe(0);
    expect(workflow.firstAltStep.totalSteps).toBeGreaterThanOrEqual(3);
    expect(workflow.lastValidBlockHeight).toBe(900);
  });

  it('does not expose canonical cash-only creation at the product boundary', async () => {
    await expect(
      prepareOfferDraft({
        clusterGenesisHash: key(1),
        programId: key(2),
        maker: key(3),
        targetMint: key(4),
        targetAllowlist: { kind: AllowlistKind.Mint, key: key(4) },
        makerStateExists: true,
        nonce: '0',
        saltHex: 'cd'.repeat(32),
        expiryUnix: '2147483647',
        giveNfts: [],
        usdc: { mint: key(10), source: key(23), decimals: 6, amountBaseUnits: '1' },
        recentFinalizedSlot: 120,
      }),
    ).rejects.toThrow(/at least one allowlisted maker NFT/);
  });

  it('derives each later ALT step only from a fresh finalized table observation', async () => {
    const prepared = await prepareOfferDraft({
      clusterGenesisHash: key(1),
      programId: key(2),
      maker: key(3),
      targetMint: key(4),
      targetAllowlist: { kind: AllowlistKind.Mint, key: key(4) },
      makerStateExists: false,
      nonce: '7',
      saltHex: 'ef'.repeat(32),
      expiryUnix: '2147483647',
      giveNfts: [
        {
          mint: key(6),
          source: key(21),
          allowlist: { kind: AllowlistKind.Mint, key: key(6) },
        },
      ],
      recentFinalizedSlot: 120,
    });
    const config = {
      chain: 'solana' as const,
      cluster: 'localnet' as const,
      clusterGenesisHash: key(1),
      programId: key(2),
      usdcMint: key(10),
      allowedTokenPrograms: [CLASSIC_TOKEN_PROGRAM_ID.toBase58()],
      maxGiveNfts: 2,
      maxOfferTtlSeconds: 604_800,
      feeBps: 0 as const,
      commitment: 'finalized' as const,
      finality: 'finalized' as const,
    };
    const wallet = {
      tabId: 5,
      origin: 'https://collectorcrypt.com',
      routeKey: 'https://collectorcrypt.com/assets/solana/test',
      targetMint: key(4),
      address: key(3),
      chain: 'solana:localnet' as const,
    };
    const next = await prepareNextMakerAltStepReview({
      prepared,
      config,
      wallet,
      lifecycleState: prepared.lookupTableLifecycle,
      rpcUrl: 'http://127.0.0.1:8899',
      getAltObservation: async () => ({
        kind: 'present',
        observedSlot: 121,
        tableAddress: prepared.lookupTablePlan.tableAddress,
        addresses: [],
        authority: key(3),
        active: true,
        lastExtendedSlot: 120,
        lastExtendedSlotStartIndex: 0,
      }),
      getLatestBlockhash: async () => ({
        context: { slot: 121 },
        value: { blockhash: key(50), lastValidBlockHeight: 900 },
      }),
    });
    expect(next.kind).toBe('step');
    if (next.kind !== 'step') throw new Error('Expected a reviewed ALT step.');
    expect(next.stepIndex).toBe(1);
    expect(next.reviewedTransaction.review).toMatchObject({
      action: 'alt_lifecycle',
      stepIndex: 1,
      plan: prepared.lookupTablePlan,
    });
    expect(next.lifecycleState.status).toBe('extend_required');

    const ready = await prepareNextMakerAltStepReview({
      prepared,
      config,
      wallet,
      lifecycleState: next.lifecycleState,
      rpcUrl: 'http://127.0.0.1:8899',
      getAltObservation: async () => ({
        kind: 'present',
        observedSlot: 123,
        tableAddress: prepared.lookupTablePlan.tableAddress,
        addresses: [...prepared.lookupTablePlan.addresses],
        authority: null,
        active: true,
        lastExtendedSlot: 122,
        lastExtendedSlotStartIndex: 0,
      }),
    });
    expect(ready).toMatchObject({
      kind: 'ready',
      snapshot: prepared.lookupTableSnapshot,
      lifecycleState: { status: 'ready' },
    });
  });
});
