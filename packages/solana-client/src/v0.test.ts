import { encodeCanonicalOffer } from '@desk/domain';
import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  TransactionInstruction,
  TransactionMessage,
  type PublicKey,
} from '@solana/web3.js';
import { describe, expect, it } from 'vitest';

import {
  assertOfferCreationAtomicFillLookupSnapshot,
  deriveAtomicFillMakerKnownLookupAddresses,
  deriveOfferCreationAtomicFillLookupAddresses,
} from './alt.js';
import { AllowlistKind } from './constants.js';
import { buildAtomicFillInstructionSequence, type FillOfferAccounts } from './instructions.js';
import {
  buildDeterministicV0AtomicFillTransaction,
  buildDeterministicV0Transaction,
  getVersionedTransactionWireSize,
  SOLANA_PACKET_DATA_SIZE,
  validateSignedV0AtomicFillTransaction,
  validateUnsignedV0AtomicFillTransaction,
  type ReviewedAddressLookupTable,
} from './v0.js';
import {
  CLUSTER,
  GET_MINT,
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
import { toPublicKey } from './pda.js';

const BLOCKHASH = key(80).toBase58();
const LOOKUP_TABLE = key(81);
const LOOKUP_AUTHORITY = key(82);
const ACTIVE_DEACTIVATION_SLOT = 0xffff_ffff_ffff_ffffn;

function giveMint(index: number): PublicKey {
  return key(40 + index);
}

function giveSource(index: number): PublicKey {
  return key(100 + index);
}

function canonicalBasket(giveNftCount: number): Uint8Array {
  return encodeCanonicalOffer({
    version: 1,
    chain: 'solana',
    clusterGenesisHash: CLUSTER.toBase58(),
    programId: PROGRAM.toBase58(),
    maker: MAKER.toBase58(),
    taker: null,
    get: [
      {
        type: 'nft',
        mint: GET_MINT.toBase58(),
        tokenProgram: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
        amount: '1',
      },
    ],
    give: [
      ...Array.from({ length: giveNftCount }, (_, index) => ({
        type: 'nft' as const,
        mint: giveMint(index).toBase58(),
        tokenProgram: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
        amount: '1' as const,
      })),
      { type: 'spl_token', mint: USDC_MINT.toBase58(), amountBaseUnits: '400000000' },
    ],
    expiryUnix: '2147483647',
    nonce: '7',
    salt: 'ab'.repeat(32),
  });
}

function benchmarkAccounts(giveNftCount: number): FillOfferAccounts {
  return {
    taker: TAKER,
    getNft: {
      source: key(20),
      destination: deriveAssociatedTokenAddress({ owner: MAKER, mint: GET_MINT }),
      mint: GET_MINT,
      allowlist: { kind: AllowlistKind.Mint, key: GET_MINT },
    },
    giveNfts: Array.from({ length: giveNftCount }, (_, index) => {
      const mint = giveMint(index);
      return {
        source: giveSource(index),
        destination: deriveAssociatedTokenAddress({ owner: TAKER, mint }),
        mint,
        allowlist: { kind: AllowlistKind.Mint, key: mint },
      };
    }),
    usdc: {
      source: key(26),
      destination: deriveAssociatedTokenAddress({ owner: TAKER, mint: USDC_MINT }),
      mint: USDC_MINT,
    },
  };
}

function lookupCandidates(
  instructions: readonly TransactionInstruction[],
  payer: PublicKey,
): PublicKey[] {
  const invokedPrograms = new Set(
    instructions.map((instruction) => instruction.programId.toBase58()),
  );
  const signers = new Set<string>([payer.toBase58()]);
  for (const instruction of instructions) {
    for (const account of instruction.keys) {
      if (account.isSigner) signers.add(account.pubkey.toBase58());
    }
  }

  const seen = new Set<string>();
  const candidates: PublicKey[] = [];
  for (const instruction of instructions) {
    for (const account of instruction.keys) {
      const address = account.pubkey.toBase58();
      if (signers.has(address) || invokedPrograms.has(address) || seen.has(address)) continue;
      seen.add(address);
      candidates.push(account.pubkey);
    }
  }
  return candidates;
}

function reviewedLookup(addresses: readonly PublicKey[]): ReviewedAddressLookupTable {
  const account = new AddressLookupTableAccount({
    key: LOOKUP_TABLE,
    state: {
      deactivationSlot: ACTIVE_DEACTIVATION_SLOT,
      lastExtendedSlot: 1,
      lastExtendedSlotStartIndex: 0,
      authority: LOOKUP_AUTHORITY,
      addresses: [...addresses],
    },
  });
  return {
    account,
    snapshot: { address: LOOKUP_TABLE, addresses: [...addresses] },
  };
}

async function benchmarkFixture(giveNftCount = 1) {
  const canonicalOffer = canonicalBasket(giveNftCount);
  const accounts = benchmarkAccounts(giveNftCount);
  const computeBudgetInstructions = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1n }),
  ];
  const ataInstructions = [
    createIdempotentAssociatedTokenInstruction({
      payer: TAKER,
      owner: MAKER,
      mint: GET_MINT,
    }),
    ...accounts.giveNfts.map(({ mint }) =>
      createIdempotentAssociatedTokenInstruction({
        payer: TAKER,
        owner: TAKER,
        mint,
      }),
    ),
    createIdempotentAssociatedTokenInstruction({
      payer: TAKER,
      owner: TAKER,
      mint: USDC_MINT,
    }),
  ];
  const instructions = await buildAtomicFillInstructionSequence({
    programId: PROGRAM,
    expectedClusterGenesisHash: CLUSTER,
    canonicalOffer,
    makerSignature: SIGNATURE,
    accounts,
    computeBudgetInstructions,
    ataInstructions,
  });
  return { canonicalOffer, accounts, instructions };
}

describe('deterministic v0 + one-ALT fill transaction', () => {
  it('benchmarks a provisionable open-offer ALT separately from an all-address lower bound', async () => {
    const fixture = await benchmarkFixture();
    const allCandidates = lookupCandidates(fixture.instructions, TAKER);
    const createTimeCandidates = deriveAtomicFillMakerKnownLookupAddresses({
      payer: TAKER,
      instructions: fixture.instructions,
      canonicalOffer: fixture.canonicalOffer,
    });
    const publicationCandidates = await deriveOfferCreationAtomicFillLookupAddresses({
      programId: PROGRAM,
      expectedClusterGenesisHash: CLUSTER,
      canonicalOffer: fixture.canonicalOffer,
      targetNftAllowlist: fixture.accounts.getNft.allowlist,
      giveNfts: fixture.accounts.giveNfts.map((accounts) => ({
        source: accounts.source,
        mint: accounts.mint,
        allowlist: accounts.allowlist,
      })),
      ...(fixture.accounts.usdc === undefined
        ? {}
        : {
            usdc: {
              source: fixture.accounts.usdc.source,
              mint: fixture.accounts.usdc.mint,
            },
          }),
    });
    expect(publicationCandidates.map((address) => address.toBase58())).toEqual(
      createTimeCandidates.map((address) => address.toBase58()),
    );
    await expect(
      assertOfferCreationAtomicFillLookupSnapshot(
        { address: LOOKUP_TABLE, addresses: publicationCandidates },
        {
          programId: PROGRAM,
          expectedClusterGenesisHash: CLUSTER,
          canonicalOffer: fixture.canonicalOffer,
          targetNftAllowlist: fixture.accounts.getNft.allowlist,
          giveNfts: fixture.accounts.giveNfts.map((accounts) => ({
            source: accounts.source,
            mint: accounts.mint,
            allowlist: accounts.allowlist,
          })),
          usdc: {
            source: fixture.accounts.usdc!.source,
            mint: fixture.accounts.usdc!.mint,
          },
        },
      ),
    ).resolves.toBeUndefined();
    await expect(
      assertOfferCreationAtomicFillLookupSnapshot(
        {
          address: LOOKUP_TABLE,
          addresses: [
            publicationCandidates[1]!,
            publicationCandidates[0]!,
            ...publicationCandidates.slice(2),
          ],
        },
        {
          programId: PROGRAM,
          expectedClusterGenesisHash: CLUSTER,
          canonicalOffer: fixture.canonicalOffer,
          targetNftAllowlist: fixture.accounts.getNft.allowlist,
          giveNfts: fixture.accounts.giveNfts.map((accounts) => ({
            source: accounts.source,
            mint: accounts.mint,
            allowlist: accounts.allowlist,
          })),
          usdc: {
            source: fixture.accounts.usdc!.source,
            mint: fixture.accounts.usdc!.mint,
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'ADDRESS_LOOKUP_MISMATCH' });
    const createTimeSet = new Set(createTimeCandidates.map((address) => address.toBase58()));
    const acceptTimeOnly = [
      fixture.accounts.getNft.source,
      ...fixture.accounts.giveNfts.map(({ destination }) => destination),
      ...(fixture.accounts.usdc === undefined ? [] : [fixture.accounts.usdc.destination]),
    ];
    for (const [index, address] of acceptTimeOnly.entries()) {
      expect(
        createTimeSet.has(toPublicKey(address, `accept-time assertion ${index}`).toBase58()),
      ).toBe(false);
    }

    const legacyMessage = new TransactionMessage({
      payerKey: TAKER,
      recentBlockhash: BLOCKHASH,
      instructions: fixture.instructions,
    }).compileToLegacyMessage();
    const allAddress = await buildDeterministicV0AtomicFillTransaction({
      payer: TAKER,
      recentBlockhash: BLOCKHASH,
      instructions: fixture.instructions,
      lookupTable: reviewedLookup(allCandidates),
      programId: PROGRAM,
      canonicalOffer: fixture.canonicalOffer,
      makerSignature: SIGNATURE,
    });
    const provisionable = await buildDeterministicV0AtomicFillTransaction({
      payer: TAKER,
      recentBlockhash: BLOCKHASH,
      instructions: fixture.instructions,
      lookupTable: reviewedLookup(createTimeCandidates),
      programId: PROGRAM,
      canonicalOffer: fixture.canonicalOffer,
      makerSignature: SIGNATURE,
    });

    const metrics = {
      packetLimit: SOLANA_PACKET_DATA_SIZE,
      canonicalBytes: fixture.canonicalOffer.length,
      fillInstructionDataBytes: fixture.instructions.at(-1)!.data.length,
      ed25519InstructionDataBytes: fixture.instructions.at(-2)!.data.length,
      legacyBytes: getVersionedTransactionWireSize(legacyMessage),
      syntheticAllAddressV0Bytes: allAddress.wireSize,
      provisionableCreateTimeV0Bytes: provisionable.wireSize,
      provisionableStaticAccounts: provisionable.staticAccountCount,
      provisionableWritableLookups: provisionable.lookupWritableCount,
      provisionableReadonlyLookups: provisionable.lookupReadonlyCount,
    };
    expect(metrics).toEqual({
      packetLimit: 1_232,
      canonicalBytes: 328,
      fillInstructionDataBytes: 340,
      ed25519InstructionDataBytes: 160,
      legacyBytes: 1_580,
      syntheticAllAddressV0Bytes: 903,
      provisionableCreateTimeV0Bytes: 996,
      provisionableStaticAccounts: 8,
      provisionableWritableLookups: 4,
      provisionableReadonlyLookups: 16,
    });
    expect(provisionable.wireSize).toBeLessThanOrEqual(SOLANA_PACKET_DATA_SIZE);
  });

  it('sweeps deterministic worst-case packet bytes for one through eight give NFTs', async () => {
    const sweep = [];
    for (let giveNfts = 1; giveNfts <= 8; giveNfts += 1) {
      const fixture = await benchmarkFixture(giveNfts);
      const createTimeCandidates = deriveAtomicFillMakerKnownLookupAddresses({
        payer: TAKER,
        instructions: fixture.instructions,
        canonicalOffer: fixture.canonicalOffer,
      });
      const lookupTable = reviewedLookup(createTimeCandidates);
      const message = new TransactionMessage({
        payerKey: TAKER,
        recentBlockhash: BLOCKHASH,
        instructions: fixture.instructions,
      }).compileToV0Message([lookupTable.account]);
      const wireSize = getVersionedTransactionWireSize(message);
      const fitsPacket = wireSize <= SOLANA_PACKET_DATA_SIZE;

      if (fitsPacket) {
        const built = await buildDeterministicV0AtomicFillTransaction({
          payer: TAKER,
          recentBlockhash: BLOCKHASH,
          instructions: fixture.instructions,
          lookupTable,
          programId: PROGRAM,
          canonicalOffer: fixture.canonicalOffer,
          makerSignature: SIGNATURE,
        });
        expect(built.wireSize).toBe(wireSize);
      } else {
        await expect(
          buildDeterministicV0AtomicFillTransaction({
            payer: TAKER,
            recentBlockhash: BLOCKHASH,
            instructions: fixture.instructions,
            lookupTable,
            programId: PROGRAM,
            canonicalOffer: fixture.canonicalOffer,
            makerSignature: SIGNATURE,
          }),
        ).rejects.toMatchObject({ code: 'TRANSACTION_TOO_LARGE' });
      }

      sweep.push({
        giveNfts,
        canonicalBytes: fixture.canonicalOffer.length,
        instructionCount: fixture.instructions.length,
        tableAddresses: createTimeCandidates.length,
        wireSize,
        fitsPacket,
      });
    }

    expect(sweep).toEqual([
      {
        giveNfts: 1,
        canonicalBytes: 328,
        instructionCount: 7,
        tableAddresses: 20,
        wireSize: 996,
        fitsPacket: true,
      },
      {
        giveNfts: 2,
        canonicalBytes: 392,
        instructionCount: 8,
        tableAddresses: 24,
        wireSize: 1_111,
        fitsPacket: true,
      },
      {
        giveNfts: 3,
        canonicalBytes: 456,
        instructionCount: 9,
        tableAddresses: 28,
        wireSize: 1_226,
        fitsPacket: true,
      },
      {
        giveNfts: 4,
        canonicalBytes: 520,
        instructionCount: 10,
        tableAddresses: 32,
        wireSize: 1_341,
        fitsPacket: false,
      },
      {
        giveNfts: 5,
        canonicalBytes: 584,
        instructionCount: 11,
        tableAddresses: 36,
        wireSize: 1_456,
        fitsPacket: false,
      },
      {
        giveNfts: 6,
        canonicalBytes: 648,
        instructionCount: 12,
        tableAddresses: 40,
        wireSize: 1_571,
        fitsPacket: false,
      },
      {
        giveNfts: 7,
        canonicalBytes: 712,
        instructionCount: 13,
        tableAddresses: 44,
        wireSize: 1_686,
        fitsPacket: false,
      },
      {
        giveNfts: 8,
        canonicalBytes: 776,
        instructionCount: 14,
        tableAddresses: 48,
        wireSize: 1_801,
        fitsPacket: false,
      },
    ]);
  });

  it('rejects mutated table snapshots, hash envelopes, and oversized packets', async () => {
    const fixture = await benchmarkFixture();
    const candidates = lookupCandidates(fixture.instructions, TAKER);
    const lookupTable = reviewedLookup(candidates);
    const built = await buildDeterministicV0AtomicFillTransaction({
      payer: TAKER,
      recentBlockhash: BLOCKHASH,
      instructions: fixture.instructions,
      lookupTable,
      programId: PROGRAM,
      canonicalOffer: fixture.canonicalOffer,
      makerSignature: SIGNATURE,
    });
    await expect(
      validateUnsignedV0AtomicFillTransaction(
        built.serializedTransaction,
        {
          payer: TAKER,
          recentBlockhash: BLOCKHASH,
          instructions: fixture.instructions,
          programId: PROGRAM,
          canonicalOffer: fixture.canonicalOffer,
          makerSignature: SIGNATURE,
        },
        {
          account: lookupTable.account,
          snapshot: {
            address: LOOKUP_TABLE,
            addresses: [key(99), ...lookupTable.snapshot.addresses.slice(1)],
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'ADDRESS_LOOKUP_MISMATCH' });

    const changedEnvelopeInstructions = fixture.instructions.map(
      (instruction) =>
        new TransactionInstruction({
          programId: instruction.programId,
          keys: instruction.keys,
          data: Buffer.from(instruction.data),
        }),
    );
    const changedEnvelope = changedEnvelopeInstructions.at(-2)!.data;
    changedEnvelope[159] = changedEnvelope[159]! ^ 1;
    await expect(
      buildDeterministicV0AtomicFillTransaction({
        payer: TAKER,
        recentBlockhash: BLOCKHASH,
        instructions: changedEnvelopeInstructions,
        lookupTable,
        programId: PROGRAM,
        canonicalOffer: fixture.canonicalOffer,
        makerSignature: SIGNATURE,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_SIGNATURE' });

    const hugeInstruction = new TransactionInstruction({
      programId: PROGRAM,
      keys: [{ pubkey: key(90), isSigner: false, isWritable: false }],
      data: Buffer.alloc(SOLANA_PACKET_DATA_SIZE),
    });
    expect(() =>
      buildDeterministicV0Transaction({
        payer: TAKER,
        recentBlockhash: BLOCKHASH,
        instructions: [hugeInstruction],
        lookupTable: reviewedLookup([key(90)]),
      }),
    ).toThrowError(expect.objectContaining({ code: 'TRANSACTION_TOO_LARGE' }));
  });

  it('validates the exact signed accept transaction after wallet return', async () => {
    const fixture = await benchmarkFixture();
    const lookupTable = reviewedLookup(
      deriveAtomicFillMakerKnownLookupAddresses({
        payer: TAKER,
        instructions: fixture.instructions,
        canonicalOffer: fixture.canonicalOffer,
      }),
    );
    const built = await buildDeterministicV0AtomicFillTransaction({
      payer: TAKER,
      recentBlockhash: BLOCKHASH,
      instructions: fixture.instructions,
      lookupTable,
      programId: PROGRAM,
      canonicalOffer: fixture.canonicalOffer,
      makerSignature: SIGNATURE,
    });
    built.transaction.signatures[0] = new Uint8Array(64).fill(7);
    await expect(
      validateSignedV0AtomicFillTransaction(
        built.transaction.serialize(),
        {
          payer: TAKER,
          recentBlockhash: BLOCKHASH,
          instructions: fixture.instructions,
          programId: PROGRAM,
          canonicalOffer: fixture.canonicalOffer,
          makerSignature: SIGNATURE,
        },
        lookupTable,
      ),
    ).resolves.toMatchObject({ version: 0 });
  });
});
