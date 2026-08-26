import { bytesToBase64, encodeCanonicalOffer } from '@desk/domain';
import {
  AllowlistKind,
  buildAtomicFillInstructionSequence,
  CLASSIC_TOKEN_PROGRAM_ID,
  deriveAssociatedTokenAddress,
  deriveAllowlistEntryPda,
  type AllowlistSelection,
} from '@desk/solana-client';
import { PublicKey } from '@solana/web3.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ReviewedTransactionCommand } from '../../src/bridge/reviewed-signing';
import type { ProtocolConfigResponse } from '../../src/lib/api';
import { assertFinalizedReviewedActionState } from '../../src/lib/reviewed-action-state';

const preflight = vi.hoisted(() => ({
  composer: vi.fn(),
  accept: vi.fn(),
  cancel: vi.fn(),
}));

vi.mock('../../src/features/compose/finalized-preflight', () => ({
  loadFinalizedComposerState: preflight.composer,
  loadFinalizedAcceptState: preflight.accept,
  loadFinalizedCancelState: preflight.cancel,
}));

const key = (byte: number) => new PublicKey(new Uint8Array(32).fill(byte)).toBase58();
const GENESIS = key(1);
const PROGRAM = key(2);
const MAKER = key(3);
const TARGET = key(4);
const GIVE = key(5);
const GIVE_TWO = key(10);
const USDC = key(11);
const PAYER = key(6);
const TARGET_SOURCE = key(20);
const GIVE_SOURCE = key(21);
const GIVE_TWO_SOURCE = key(22);
const USDC_SOURCE = key(23);
const TOKEN = CLASSIC_TOKEN_PROGRAM_ID.toBase58();
const targetAllowlist = { kind: AllowlistKind.Mint, key: TARGET } as const;
const giveAllowlist = { kind: AllowlistKind.Mint, key: GIVE } as const;

const config: ProtocolConfigResponse = {
  chain: 'solana',
  cluster: 'localnet',
  clusterGenesisHash: GENESIS,
  programId: PROGRAM,
  usdcMint: key(9),
  allowedTokenPrograms: [TOKEN],
  maxGiveNfts: 2,
  maxOfferTtlSeconds: 604_800,
  feeBps: 0,
  commitment: 'finalized',
  finality: 'finalized',
};

function canonicalOffer(maker = MAKER) {
  return encodeCanonicalOffer({
    version: 1,
    chain: 'solana',
    clusterGenesisHash: GENESIS,
    programId: PROGRAM,
    maker,
    taker: null,
    get: [{ type: 'nft', mint: TARGET, tokenProgram: TOKEN, amount: '1' }],
    give: [{ type: 'nft', mint: GIVE, tokenProgram: TOKEN, amount: '1' }],
    expiryUnix: '2000000000',
    nonce: '7',
    salt: 'ab'.repeat(32),
  });
}

function common(address: string, transactionKind: 'legacy' | 'versioned') {
  return {
    type: 'SIGN_REVIEWED_TRANSACTION' as const,
    tabId: 7,
    origin: 'https://collectorcrypt.com',
    routeKey: 'https://collectorcrypt.com/assets/solana/example',
    targetMint: TARGET,
    walletId: 'standard:phantom' as const,
    address,
    chain: 'solana:localnet' as const,
    transactionBase64: 'AQID',
    transactionKind,
    timeoutMs: 60_000,
  };
}

function makerCommand(action: 'create_prep' | 'alt_lifecycle'): ReviewedTransactionCommand {
  const shared = {
    payer: MAKER,
    recentBlockhash: key(8),
    expectedClusterGenesisHash: GENESIS,
    programId: PROGRAM,
    canonicalOfferBase64: bytesToBase64(canonicalOffer()),
  };
  return action === 'create_prep'
    ? {
        ...common(MAKER, 'legacy'),
        review: {
          ...shared,
          action,
          makerStateExists: false,
          giveNfts: [{ source: GIVE_SOURCE, mint: GIVE, tokenProgram: TOKEN }],
        },
      }
    : {
        ...common(MAKER, 'legacy'),
        review: {
          ...shared,
          action,
          targetNftAllowlist: targetAllowlist,
          giveNfts: [{ source: GIVE_SOURCE, mint: GIVE, allowlist: giveAllowlist }],
          plan: {
            version: 1,
            tableAddress: key(30),
            authority: MAKER,
            payer: MAKER,
            recentSlot: '50',
            addresses: [key(31)],
          },
          stepIndex: 0,
        },
      };
}

function atomicCommand(): ReviewedTransactionCommand {
  const accounts = Array.from({ length: 21 }, (_, index) => ({
    pubkey: key(80 + index),
    isSigner: false,
    isWritable: false,
  }));
  accounts[11]!.pubkey = TARGET_SOURCE;
  accounts[15]!.pubkey = deriveAllowlistEntryPda(
    PROGRAM,
    targetAllowlist.kind,
    targetAllowlist.key,
  ).address.toBase58();
  accounts[16]!.pubkey = GIVE_SOURCE;
  accounts[20]!.pubkey = deriveAllowlistEntryPda(
    PROGRAM,
    giveAllowlist.kind,
    giveAllowlist.key,
  ).address.toBase58();
  return {
    ...common(PAYER, 'versioned'),
    review: {
      action: 'atomic_fill',
      payer: PAYER,
      recentBlockhash: key(8),
      expectedClusterGenesisHash: GENESIS,
      programId: PROGRAM,
      canonicalOfferBase64: bytesToBase64(canonicalOffer()),
      makerSignatureBase64: bytesToBase64(new Uint8Array(64).fill(1)),
      instructions: [{ programId: PROGRAM, accounts, dataBase64: 'AQID' }],
      lookupTable: { address: key(40), addresses: [key(41)] },
    },
  };
}

function composerState(overrides: Record<string, unknown> = {}) {
  return {
    checkedSlot: 88,
    chainUnix: 1_900_000_000n,
    makerStateExists: false,
    minNonce: 7n,
    targetAllowlist: targetAllowlist as AllowlistSelection,
    giveNfts: [{ mint: GIVE, source: GIVE_SOURCE, allowlist: giveAllowlist as AllowlistSelection }],
    ...overrides,
  };
}

function acceptState(overrides: Record<string, unknown> = {}) {
  return {
    checkedSlot: 99,
    chainUnix: 1_900_000_000n,
    targetSource: TARGET_SOURCE,
    targetAllowlist: targetAllowlist as AllowlistSelection,
    giveNfts: [{ mint: GIVE, source: GIVE_SOURCE, allowlist: giveAllowlist as AllowlistSelection }],
    ...overrides,
  };
}

describe('reviewed command to finalized action-state adapter', () => {
  beforeEach(() => {
    preflight.composer.mockReset();
    preflight.accept.mockReset();
    preflight.cancel.mockReset();
  });

  it.each(['create_prep', 'alt_lifecycle'] as const)(
    'dispatches %s with exact reviewed sources and minContextSlot',
    async (action) => {
      preflight.composer.mockResolvedValue(composerState());
      const command = makerCommand(action);
      await expect(
        assertFinalizedReviewedActionState({
          command,
          config,
          rpcUrl: 'http://127.0.0.1:8899',
          minContextSlot: 77,
        }),
      ).resolves.toEqual({ observedSlot: 88, chainUnix: 1_900_000_000n });
      expect(preflight.composer).toHaveBeenCalledWith(
        expect.objectContaining({
          maker: MAKER,
          targetMint: TARGET,
          giveMints: [GIVE],
          minContextSlot: 77,
        }),
      );
    },
  );

  it('maps exact atomic-fill account indices into finalized maker/target checks', async () => {
    preflight.accept.mockResolvedValue(acceptState());
    const command = atomicCommand();
    await expect(
      assertFinalizedReviewedActionState({
        command,
        config,
        rpcUrl: 'http://127.0.0.1:8899',
        minContextSlot: 91,
      }),
    ).resolves.toEqual({ observedSlot: 99, chainUnix: 1_900_000_000n });
    expect(preflight.accept).toHaveBeenCalledWith(
      expect.objectContaining({
        acceptor: PAYER,
        minContextSlot: 91,
        makerSources: { giveNfts: [{ mint: GIVE, tokenAccount: GIVE_SOURCE }] },
      }),
    );
  });

  it('maps an actual N=2 + USDC fill instruction into exact finalized maker sources', async () => {
    const offer = encodeCanonicalOffer({
      version: 1,
      chain: 'solana',
      clusterGenesisHash: GENESIS,
      programId: PROGRAM,
      maker: MAKER,
      taker: null,
      get: [{ type: 'nft', mint: TARGET, tokenProgram: TOKEN, amount: '1' }],
      give: [
        { type: 'nft', mint: GIVE, tokenProgram: TOKEN, amount: '1' },
        { type: 'nft', mint: GIVE_TWO, tokenProgram: TOKEN, amount: '1' },
        { type: 'spl_token', mint: USDC, amountBaseUnits: '2500000' },
      ],
      expiryUnix: '2000000000',
      nonce: '7',
      salt: 'cd'.repeat(32),
    });
    const giveTwoAllowlist = { kind: AllowlistKind.Mint, key: GIVE_TWO } as const;
    const instructions = await buildAtomicFillInstructionSequence({
      programId: PROGRAM,
      expectedClusterGenesisHash: GENESIS,
      canonicalOffer: offer,
      makerSignature: new Uint8Array(64).fill(1),
      accounts: {
        taker: PAYER,
        getNft: {
          source: TARGET_SOURCE,
          destination: deriveAssociatedTokenAddress({ owner: MAKER, mint: TARGET }),
          mint: TARGET,
          allowlist: targetAllowlist,
        },
        giveNfts: [
          {
            source: GIVE_SOURCE,
            destination: deriveAssociatedTokenAddress({ owner: PAYER, mint: GIVE }),
            mint: GIVE,
            allowlist: giveAllowlist,
          },
          {
            source: GIVE_TWO_SOURCE,
            destination: deriveAssociatedTokenAddress({ owner: PAYER, mint: GIVE_TWO }),
            mint: GIVE_TWO,
            allowlist: giveTwoAllowlist,
          },
        ],
        usdc: {
          source: USDC_SOURCE,
          destination: deriveAssociatedTokenAddress({ owner: PAYER, mint: USDC }),
          mint: USDC,
        },
      },
    });
    const fill = instructions.at(-1)!;
    expect(fill.keys[16]?.pubkey.toBase58()).toBe(GIVE_SOURCE);
    expect(fill.keys[20]?.pubkey.toBase58()).toBe(
      deriveAllowlistEntryPda(PROGRAM, giveAllowlist.kind, giveAllowlist.key).address.toBase58(),
    );
    expect(fill.keys[21]?.pubkey.toBase58()).toBe(GIVE_TWO_SOURCE);
    expect(fill.keys[25]?.pubkey.toBase58()).toBe(
      deriveAllowlistEntryPda(
        PROGRAM,
        giveTwoAllowlist.kind,
        giveTwoAllowlist.key,
      ).address.toBase58(),
    );
    expect(fill.keys[26]?.pubkey.toBase58()).toBe(USDC_SOURCE);

    const command: ReviewedTransactionCommand = {
      ...common(PAYER, 'versioned'),
      review: {
        action: 'atomic_fill',
        payer: PAYER,
        recentBlockhash: key(8),
        expectedClusterGenesisHash: GENESIS,
        programId: PROGRAM,
        canonicalOfferBase64: bytesToBase64(offer),
        makerSignatureBase64: bytesToBase64(new Uint8Array(64).fill(1)),
        instructions: instructions.map((instruction) => ({
          programId: instruction.programId.toBase58(),
          accounts: instruction.keys.map((account) => ({
            pubkey: account.pubkey.toBase58(),
            isSigner: account.isSigner,
            isWritable: account.isWritable,
          })),
          dataBase64: bytesToBase64(instruction.data),
        })),
        lookupTable: { address: key(40), addresses: [key(41)] },
      },
    };
    preflight.accept.mockResolvedValue(
      acceptState({
        giveNfts: [
          { mint: GIVE, source: GIVE_SOURCE, allowlist: giveAllowlist as AllowlistSelection },
          {
            mint: GIVE_TWO,
            source: GIVE_TWO_SOURCE,
            allowlist: giveTwoAllowlist as AllowlistSelection,
          },
        ],
        usdc: {
          mint: USDC,
          source: USDC_SOURCE,
          decimals: 6,
          amountBaseUnits: '2500000',
        },
      }),
    );
    await expect(
      assertFinalizedReviewedActionState({
        command,
        config: { ...config, usdcMint: USDC },
        rpcUrl: 'http://127.0.0.1:8899',
        minContextSlot: 91,
      }),
    ).resolves.toEqual({ observedSlot: 99, chainUnix: 1_900_000_000n });
    expect(preflight.accept).toHaveBeenCalledWith(
      expect.objectContaining({
        makerSources: {
          giveNfts: [
            { mint: GIVE, tokenAccount: GIVE_SOURCE },
            { mint: GIVE_TWO, tokenAccount: GIVE_TWO_SOURCE },
          ],
          usdcTokenAccount: USDC_SOURCE,
        },
      }),
    );
  });

  it.each([
    ['source', { targetSource: key(55) }],
    [
      'allowlist',
      { targetAllowlist: { kind: AllowlistKind.Mint, key: key(56) } as AllowlistSelection },
    ],
  ] as const)('rejects changed finalized atomic %s state', async (_label, override) => {
    preflight.accept.mockResolvedValue(acceptState(override));
    await expect(
      assertFinalizedReviewedActionState({
        command: atomicCommand(),
        config,
        rpcUrl: 'http://127.0.0.1:8899',
        minContextSlot: 91,
      }),
    ).rejects.toMatchObject({ code: 'INTENT_MISMATCH' });
  });

  it('dispatches cancel with paused-safe finalized receipt checks and minContextSlot', async () => {
    preflight.cancel.mockResolvedValue({ checkedSlot: 111 });
    const create = makerCommand('create_prep');
    const command: ReviewedTransactionCommand = {
      ...create,
      review: {
        action: 'cancel',
        payer: MAKER,
        recentBlockhash: key(8),
        expectedClusterGenesisHash: GENESIS,
        programId: PROGRAM,
        canonicalOfferBase64: bytesToBase64(canonicalOffer()),
      },
    };
    await expect(
      assertFinalizedReviewedActionState({
        command,
        config,
        rpcUrl: 'http://127.0.0.1:8899',
        minContextSlot: 105,
      }),
    ).resolves.toEqual({ observedSlot: 111 });
    expect(preflight.cancel).toHaveBeenCalledWith(
      expect.objectContaining({ maker: MAKER, minContextSlot: 105 }),
    );
  });

  it('rejects maker preparation at finalized chain expiry', async () => {
    preflight.composer.mockResolvedValue(composerState({ chainUnix: 2_000_000_000n }));
    await expect(
      assertFinalizedReviewedActionState({
        command: makerCommand('create_prep'),
        config,
        rpcUrl: 'http://127.0.0.1:8899',
      }),
    ).rejects.toMatchObject({ code: 'OFFER_EXPIRED' });
  });
});
