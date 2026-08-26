import { decodeCanonicalOffer, hashCanonicalOffer, sha256 } from '@desk/domain';
import { ComputeBudgetProgram, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';

import { SETTLEMENT_INSTRUCTION_DISCRIMINATORS } from './anchor.js';
import { AllowlistKind, Ed25519Program } from './constants.js';
import {
  assertAtomicFillInstructionSequence,
  buildAtomicFillInstructionSequence,
  createFillOfferInstruction,
  createInitializeConfigInstruction,
  createUpsertAllowlistInstruction,
  decodeFillOfferInstructionData,
  type FillOfferAccounts,
} from './instructions.js';
import { deriveFillReceiptPda } from './pda.js';
import { deriveProgramDataPda } from './pda.js';
import {
  canonicalOfferBytes,
  CLUSTER,
  GET_MINT,
  GIVE_MINT_A,
  GIVE_MINT_B,
  key,
  MAKER,
  PROGRAM,
  SIGNATURE,
  TAKER,
  USDC_MINT,
} from './test-fixtures.js';
import {
  createIdempotentAssociatedTokenInstruction,
  deriveAssociatedTokenAddress,
} from './token.js';

function fillAccounts(): FillOfferAccounts {
  return {
    taker: TAKER,
    getNft: {
      source: key(20),
      destination: deriveAssociatedTokenAddress({ owner: MAKER, mint: GET_MINT }),
      mint: GET_MINT,
      allowlist: { kind: AllowlistKind.Mint, key: GET_MINT },
    },
    giveNfts: [
      {
        source: key(22),
        destination: deriveAssociatedTokenAddress({ owner: TAKER, mint: GIVE_MINT_A }),
        mint: GIVE_MINT_A,
        allowlist: { kind: AllowlistKind.Mint, key: GIVE_MINT_A },
      },
      {
        source: key(24),
        destination: deriveAssociatedTokenAddress({ owner: TAKER, mint: GIVE_MINT_B }),
        mint: GIVE_MINT_B,
        allowlist: { kind: AllowlistKind.Mint, key: GIVE_MINT_B },
      },
    ],
    usdc: {
      source: key(26),
      destination: deriveAssociatedTokenAddress({ owner: TAKER, mint: USDC_MINT }),
      mint: USDC_MINT,
    },
  };
}

describe('Anchor instruction builders', () => {
  it('pins every discriminator to Anchor sha256(global:<snake_case>)', async () => {
    const names = {
      initializeConfig: 'initialize_config',
      setPause: 'set_pause',
      upsertAllowlist: 'upsert_allowlist',
      initMakerState: 'init_maker_state',
      advanceMinNonce: 'advance_min_nonce',
      cancelOffer: 'cancel_offer',
      fillOffer: 'fill_offer',
    } as const;
    for (const [keyName, snakeCase] of Object.entries(names) as Array<
      [keyof typeof names, (typeof names)[keyof typeof names]]
    >) {
      const digest = await sha256(new TextEncoder().encode(`global:${snakeCase}`));
      expect(SETTLEMENT_INSTRUCTION_DISCRIMINATORS[keyName]).toEqual(digest.slice(0, 8));
    }
  });

  it('uses the exact initialize_config discriminator, args, and account order', () => {
    const instruction = createInitializeConfigInstruction({
      programId: PROGRAM,
      admin: MAKER,
      clusterGenesisHash: CLUSTER.toBytes(),
      usdcMint: USDC_MINT,
      maxGiveNfts: 4,
    });
    expect(instruction.programId.equals(PROGRAM)).toBe(true);
    expect([...instruction.data.subarray(0, 8)]).toEqual([
      ...SETTLEMENT_INSTRUCTION_DISCRIMINATORS.initializeConfig,
    ]);
    expect(instruction.data.length).toBe(8 + 32 + 32 + 2);
    expect(instruction.keys).toHaveLength(5);
    expect(instruction.keys[1]).toMatchObject({
      pubkey: MAKER,
      isSigner: true,
      isWritable: true,
    });
    expect(instruction.keys[2]!.pubkey.equals(PROGRAM)).toBe(true);
    expect(instruction.keys[3]!.pubkey.equals(deriveProgramDataPda(PROGRAM).address)).toBe(true);
    expect(instruction.keys[4]!.pubkey.equals(SystemProgram.programId)).toBe(true);
  });

  it('derives the upsert allowlist PDA and rejects unknown capability bits', () => {
    const instruction = createUpsertAllowlistInstruction({
      programId: PROGRAM,
      admin: MAKER,
      kind: AllowlistKind.Mint,
      key: GET_MINT,
      capabilities: 1,
      active: true,
    });
    expect(instruction.keys[2]!.pubkey.toBase58()).toBe(
      'C6kC2YqV49NwtRHzQBevwaCHk85L9cCFntbBgCeG1ooo',
    );
    expect(() =>
      createUpsertAllowlistInstruction({
        programId: PROGRAM,
        admin: MAKER,
        kind: AllowlistKind.Mint,
        key: GET_MINT,
        capabilities: 1 << 15,
        active: true,
      }),
    ).toThrowError(expect.objectContaining({ code: 'INTENT_MISMATCH' }));
  });

  it('builds canonical fill data and the fixed/dynamic account layout', async () => {
    const canonicalOffer = canonicalOfferBytes();
    const instruction = await createFillOfferInstruction({
      programId: PROGRAM,
      expectedClusterGenesisHash: CLUSTER,
      canonicalOffer,
      accounts: fillAccounts(),
    });
    expect(instruction.keys).toHaveLength(11 + 3 * 5 + 3);
    expect(instruction.keys[1]).toMatchObject({
      pubkey: TAKER,
      isSigner: true,
      isWritable: true,
    });
    expect(instruction.keys[2]!.pubkey.equals(MAKER)).toBe(true);
    expect(
      instruction.keys[5]!.pubkey.equals(
        deriveFillReceiptPda(
          PROGRAM,
          await hashCanonicalOffer(decodeCanonicalOffer(canonicalOffer)),
        ).address,
      ),
    ).toBe(true);
    expect(instruction.keys[11]!.pubkey.equals(key(20))).toBe(true);
    expect(instruction.keys[16]!.pubkey.equals(key(22))).toBe(true);
    expect(instruction.keys[21]!.pubkey.equals(key(24))).toBe(true);
    expect(instruction.keys[26]!.pubkey.equals(key(26))).toBe(true);
    expect(decodeFillOfferInstructionData(new Uint8Array(instruction.data))).toEqual({
      canonicalOffer,
    });
    expect(instruction.data).toHaveLength(8 + 4 + canonicalOffer.length);
  });

  it('orders compute budget immediately before Ed25519 + fill when no ATAs are needed', async () => {
    const canonicalOffer = canonicalOfferBytes();
    const instructions = await buildAtomicFillInstructionSequence({
      programId: PROGRAM,
      expectedClusterGenesisHash: CLUSTER,
      canonicalOffer,
      makerSignature: SIGNATURE,
      accounts: fillAccounts(),
      computeBudgetInstructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 })],
    });
    expect(instructions.map((instruction) => instruction.programId.toBase58())).toEqual([
      ComputeBudgetProgram.programId.toBase58(),
      Ed25519Program.programId.toBase58(),
      PROGRAM.toBase58(),
    ]);
    await expect(
      assertAtomicFillInstructionSequence(instructions, {
        programId: PROGRAM,
        payer: TAKER,
        canonicalOffer,
        makerSignature: SIGNATURE,
      }),
    ).resolves.toBeUndefined();

    await expect(
      assertAtomicFillInstructionSequence([instructions[0]!, instructions[2]!, instructions[1]!], {
        programId: PROGRAM,
        payer: TAKER,
        canonicalOffer,
        makerSignature: SIGNATURE,
      }),
    ).rejects.toMatchObject({ code: 'WRONG_PROGRAM' });
  });

  it('allows only canonical idempotent ATAs for reviewed fill destinations', async () => {
    const canonicalOffer = canonicalOfferBytes();
    const accounts = fillAccounts();
    const getDestination = deriveAssociatedTokenAddress({ owner: MAKER, mint: GET_MINT });
    const withAtaDestination: FillOfferAccounts = {
      ...accounts,
      getNft: { ...accounts.getNft, destination: getDestination },
    };
    const ata = createIdempotentAssociatedTokenInstruction({
      payer: TAKER,
      owner: MAKER,
      mint: GET_MINT,
    });
    const instructions = await buildAtomicFillInstructionSequence({
      programId: PROGRAM,
      expectedClusterGenesisHash: CLUSTER,
      canonicalOffer,
      makerSignature: SIGNATURE,
      accounts: withAtaDestination,
      computeBudgetInstructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 })],
      ataInstructions: [ata],
    });
    expect(instructions.map((instruction) => instruction.programId.toBase58())).toEqual([
      ComputeBudgetProgram.programId.toBase58(),
      ata.programId.toBase58(),
      Ed25519Program.programId.toBase58(),
      PROGRAM.toBase58(),
    ]);
    const malformedAta = new TransactionInstruction({
      programId: ata.programId,
      keys: ata.keys,
      data: Buffer.from([2]),
    });
    await expect(
      assertAtomicFillInstructionSequence(
        [instructions[0]!, malformedAta, instructions[2]!, instructions[3]!],
        { programId: PROGRAM, payer: TAKER, canonicalOffer, makerSignature: SIGNATURE },
      ),
    ).rejects.toMatchObject({ code: 'WRONG_ACCOUNTS' });
    await expect(
      assertAtomicFillInstructionSequence(
        [instructions[0]!, instructions[0]!, instructions[2]!, instructions[3]!],
        { programId: PROGRAM, payer: TAKER, canonicalOffer, makerSignature: SIGNATURE },
      ),
    ).rejects.toMatchObject({ code: 'WRONG_INSTRUCTION_ORDER' });

    await expect(
      buildAtomicFillInstructionSequence({
        programId: PROGRAM,
        expectedClusterGenesisHash: CLUSTER,
        canonicalOffer,
        makerSignature: SIGNATURE,
        accounts: withAtaDestination,
        ataInstructions: [
          createIdempotentAssociatedTokenInstruction({
            payer: TAKER,
            owner: MAKER,
            mint: key(31),
          }),
        ],
      }),
    ).rejects.toMatchObject({ code: 'WRONG_ACCOUNTS' });
  });

  it('rejects self-consistent noncanonical fill destinations and fixed account roles', async () => {
    const canonicalOffer = canonicalOfferBytes();
    const instructions = await buildAtomicFillInstructionSequence({
      programId: PROGRAM,
      expectedClusterGenesisHash: CLUSTER,
      canonicalOffer,
      makerSignature: SIGNATURE,
      accounts: fillAccounts(),
    });
    const fill = instructions.at(-1)!;
    const substitute = (index: number, pubkey = key(31)) =>
      new TransactionInstruction({
        programId: fill.programId,
        keys: fill.keys.map((meta, metaIndex) =>
          metaIndex === index ? { ...meta, pubkey } : { ...meta },
        ),
        data: fill.data,
      });
    for (const index of [0, 12, 17, 22, 27] as const) {
      await expect(
        assertAtomicFillInstructionSequence([...instructions.slice(0, -1), substitute(index)], {
          programId: PROGRAM,
          payer: TAKER,
          canonicalOffer,
          makerSignature: SIGNATURE,
        }),
      ).rejects.toMatchObject({ code: 'WRONG_ACCOUNTS' });
    }

    const substitutedTaker = key(31);
    const coordinated = new TransactionInstruction({
      programId: fill.programId,
      keys: fill.keys.map((meta, index) => {
        const replacements = new Map([
          [1, substitutedTaker],
          [17, deriveAssociatedTokenAddress({ owner: substitutedTaker, mint: GIVE_MINT_A })],
          [22, deriveAssociatedTokenAddress({ owner: substitutedTaker, mint: GIVE_MINT_B })],
          [27, deriveAssociatedTokenAddress({ owner: substitutedTaker, mint: USDC_MINT })],
        ]);
        return { ...meta, pubkey: replacements.get(index) ?? meta.pubkey };
      }),
      data: fill.data,
    });
    await expect(
      assertAtomicFillInstructionSequence([...instructions.slice(0, -1), coordinated], {
        programId: PROGRAM,
        payer: TAKER,
        canonicalOffer,
        makerSignature: SIGNATURE,
      }),
    ).rejects.toMatchObject({ code: 'OWNER_MISMATCH' });
  });

  it('rejects wrong program domains and mismatched economic accounts', async () => {
    const canonicalOffer = canonicalOfferBytes();
    const wrongDomain = new Uint8Array(canonicalOffer);
    wrongDomain.set(key(11).toBytes(), 10 + 2 + 32);
    await expect(
      createFillOfferInstruction({
        programId: PROGRAM,
        expectedClusterGenesisHash: CLUSTER,
        canonicalOffer: wrongDomain,
        accounts: fillAccounts(),
      }),
    ).rejects.toMatchObject({ code: 'DOMAIN_MISMATCH' });

    const wrongAccounts = fillAccounts();
    await expect(
      createFillOfferInstruction({
        programId: PROGRAM,
        expectedClusterGenesisHash: CLUSTER,
        canonicalOffer,
        accounts: {
          ...wrongAccounts,
          getNft: { ...wrongAccounts.getNft, mint: key(11) },
        },
      }),
    ).rejects.toMatchObject({ code: 'WRONG_ACCOUNTS' });

    await expect(
      createFillOfferInstruction({
        programId: PROGRAM,
        expectedClusterGenesisHash: CLUSTER,
        canonicalOffer,
        accounts: {
          ...wrongAccounts,
          getNft: { ...wrongAccounts.getNft, destination: MAKER },
        },
      }),
    ).rejects.toMatchObject({ code: 'WRONG_ACCOUNTS' });

    expect(decodeCanonicalOffer(canonicalOffer).give[0]!.type).toBe('nft');
  });
});
