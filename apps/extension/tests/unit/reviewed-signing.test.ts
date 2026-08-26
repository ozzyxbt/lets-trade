import { bytesToBase64, encodeCanonicalOffer } from '@desk/domain';
import {
  AllowlistKind,
  buildAtomicFillInstructionSequence,
  buildDeterministicV0AtomicFillTransaction,
  CLASSIC_TOKEN_PROGRAM_ID,
  deriveAtomicFillMakerKnownLookupAddresses,
  deriveAssociatedTokenAddress,
} from '@desk/solana-client';
import {
  AddressLookupTableAccount,
  AddressLookupTableProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
} from '@solana/web3.js';
import { describe, expect, it, vi } from 'vitest';

import { validateReviewedTransactionCommand } from '../../src/bridge/reviewed-signing';

const key = (byte: number) => new PublicKey(new Uint8Array(32).fill(byte));
const blockhash = '11111111111111111111111111111111';
const activeDeactivationSlot = 0xffff_ffff_ffff_ffffn;

function altAccountData(input: {
  addresses: readonly PublicKey[];
  authority?: PublicKey;
  lastExtendedSlot?: number;
}): Uint8Array {
  const bytes = new Uint8Array(56 + input.addresses.length * 32);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 1, true);
  view.setBigUint64(4, activeDeactivationSlot, true);
  view.setBigUint64(12, BigInt(input.lastExtendedSlot ?? 10), true);
  if (input.authority) {
    bytes[21] = 1;
    bytes.set(input.authority.toBytes(), 22);
  }
  input.addresses.forEach((address, index) => bytes.set(address.toBytes(), 56 + index * 32));
  return bytes;
}

function altRpcResponse(input: {
  addresses: readonly PublicKey[];
  authority?: PublicKey;
  contextSlot?: number;
  lastExtendedSlot?: number;
}): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      result: {
        context: { slot: input.contextSlot ?? 11 },
        value: {
          executable: false,
          owner: AddressLookupTableProgram.programId.toBase58(),
          data: [
            bytesToBase64(
              altAccountData({
                addresses: input.addresses,
                ...(input.authority ? { authority: input.authority } : {}),
                ...(input.lastExtendedSlot === undefined
                  ? {}
                  : { lastExtendedSlot: input.lastExtendedSlot }),
              }),
            ),
            'base64',
          ],
        },
      },
    }),
  );
}

function selfDescribedCommand(action: 'delegation' | 'atomic_fill' = 'delegation') {
  const payer = Keypair.generate();
  const targetMint = key(4);
  const program = key(2);
  const instruction = SystemProgram.transfer({
    fromPubkey: payer.publicKey,
    toPubkey: key(30),
    lamports: 1,
  });
  const transaction = new Transaction({
    feePayer: payer.publicKey,
    recentBlockhash: blockhash,
  }).add(instruction);
  const canonicalOffer = encodeCanonicalOffer({
    version: 1,
    chain: 'solana',
    clusterGenesisHash: key(1).toBase58(),
    programId: program.toBase58(),
    maker: key(3).toBase58(),
    taker: payer.publicKey.toBase58(),
    get: [
      {
        type: 'nft',
        mint: targetMint.toBase58(),
        tokenProgram: CLASSIC_TOKEN_PROGRAM_ID.toBase58(),
        amount: '1',
      },
    ],
    give: [{ type: 'spl_token', mint: key(5).toBase58(), amountBaseUnits: '1' }],
    expiryUnix: '2000000000',
    nonce: '7',
    salt: 'ab'.repeat(32),
  });
  return {
    payer,
    command: {
      type: 'SIGN_REVIEWED_TRANSACTION' as const,
      tabId: 7,
      routeKey: 'https://collectorcrypt.com/assets/solana/example',
      targetMint: targetMint.toBase58(),
      walletId: 'legacy:phantom',
      address: payer.publicKey.toBase58(),
      chain: 'solana:localnet' as const,
      transactionBase64: bytesToBase64(
        transaction.serialize({ requireAllSignatures: false, verifySignatures: false }),
      ),
      transactionKind: 'legacy' as const,
      timeoutMs: 60_000,
      review: {
        action,
        payer: payer.publicKey.toBase58(),
        recentBlockhash: blockhash,
        instructions: [
          {
            programId: instruction.programId.toBase58(),
            accounts: instruction.keys.map((account) => ({
              pubkey: account.pubkey.toBase58(),
              isSigner: account.isSigner,
              isWritable: account.isWritable,
            })),
            dataBase64: bytesToBase64(new Uint8Array(instruction.data)),
          },
        ],
        ...(action === 'atomic_fill'
          ? {
              atomicFill: {
                programId: program.toBase58(),
                canonicalOfferBase64: bytesToBase64(canonicalOffer),
                makerSignatureBase64: bytesToBase64(new Uint8Array(64).fill(9)),
              },
            }
          : {}),
      },
    },
  };
}

async function versionedAtomicCommand(tableKey = key(80)) {
  const payer = Keypair.generate();
  const targetMint = key(4);
  const giveMint = key(6);
  const program = key(2);
  const maker = key(3);
  const cluster = key(1);
  const makerSignature = new Uint8Array(64).fill(9);
  const canonicalOffer = encodeCanonicalOffer({
    version: 1,
    chain: 'solana',
    clusterGenesisHash: cluster.toBase58(),
    programId: program.toBase58(),
    maker: maker.toBase58(),
    taker: payer.publicKey.toBase58(),
    get: [
      {
        type: 'nft',
        mint: targetMint.toBase58(),
        tokenProgram: CLASSIC_TOKEN_PROGRAM_ID.toBase58(),
        amount: '1',
      },
    ],
    give: [
      {
        type: 'nft',
        mint: giveMint.toBase58(),
        tokenProgram: CLASSIC_TOKEN_PROGRAM_ID.toBase58(),
        amount: '1',
      },
    ],
    expiryUnix: '2000000000',
    nonce: '7',
    salt: 'ab'.repeat(32),
  });
  const instructions = await buildAtomicFillInstructionSequence({
    programId: program,
    expectedClusterGenesisHash: cluster,
    canonicalOffer,
    makerSignature,
    accounts: {
      taker: payer.publicKey,
      getNft: {
        source: key(20),
        destination: deriveAssociatedTokenAddress({ owner: maker, mint: targetMint }),
        mint: targetMint,
        allowlist: { kind: AllowlistKind.Mint, key: targetMint },
      },
      giveNfts: [
        {
          source: key(21),
          destination: deriveAssociatedTokenAddress({ owner: payer.publicKey, mint: giveMint }),
          mint: giveMint,
          allowlist: { kind: AllowlistKind.Mint, key: giveMint },
        },
      ],
    },
  });
  const addresses = deriveAtomicFillMakerKnownLookupAddresses({
    payer: payer.publicKey,
    instructions,
    canonicalOffer,
  });
  const account = new AddressLookupTableAccount({
    key: tableKey,
    state: {
      deactivationSlot: activeDeactivationSlot,
      lastExtendedSlot: 10,
      lastExtendedSlotStartIndex: 0,
      addresses,
    },
  });
  const built = await buildDeterministicV0AtomicFillTransaction({
    payer: payer.publicKey,
    recentBlockhash: blockhash,
    instructions,
    lookupTable: {
      account,
      snapshot: { address: tableKey, addresses },
    },
    programId: program,
    canonicalOffer,
    makerSignature,
  });
  return {
    addresses,
    command: {
      type: 'SIGN_REVIEWED_TRANSACTION' as const,
      tabId: 7,
      routeKey: 'https://collectorcrypt.com/assets/solana/example',
      targetMint: targetMint.toBase58(),
      walletId: 'standard:test',
      address: payer.publicKey.toBase58(),
      chain: 'solana:localnet' as const,
      transactionBase64: bytesToBase64(built.serializedTransaction),
      transactionKind: 'versioned' as const,
      timeoutMs: 60_000,
      review: {
        action: 'atomic_fill' as const,
        payer: payer.publicKey.toBase58(),
        recentBlockhash: blockhash,
        instructions: instructions.map((instruction) => ({
          programId: instruction.programId.toBase58(),
          accounts: instruction.keys.map((accountMeta) => ({
            pubkey: accountMeta.pubkey.toBase58(),
            isSigner: accountMeta.isSigner,
            isWritable: accountMeta.isWritable,
          })),
          dataBase64: bytesToBase64(new Uint8Array(instruction.data)),
        })),
        atomicFill: {
          programId: program.toBase58(),
          canonicalOfferBase64: bytesToBase64(canonicalOffer),
          makerSignatureBase64: bytesToBase64(makerSignature),
        },
        lookupTable: {
          address: tableKey.toBase58(),
          addresses: addresses.map((address) => address.toBase58()),
        },
      },
    },
  };
}

describe('reviewed wallet transaction gate', () => {
  it('keeps non-fill actions disabled until each has semantic validation', async () => {
    const { command } = selfDescribedCommand();
    await expect(validateReviewedTransactionCommand(command)).rejects.toThrow(
      /only enables semantic validation for atomic fills/,
    );
  });

  it('rejects a self-described transfer presented as an atomic fill', async () => {
    const { command } = selfDescribedCommand('atomic_fill');
    await expect(validateReviewedTransactionCommand(command, 1_900_000_000n)).rejects.toThrow(
      /Fill transaction is incomplete/,
    );
  });

  it('rejects bytes signed before the exact atomic review gate', async () => {
    const { command, payer } = selfDescribedCommand('atomic_fill');
    const signed = Transaction.from(
      Uint8Array.from(atob(command.transactionBase64), (character) => character.charCodeAt(0)),
    );
    signed.partialSign(payer);
    await expect(
      validateReviewedTransactionCommand(
        { ...command, transactionBase64: bytesToBase64(signed.serialize()) },
        1_900_000_000n,
      ),
    ).rejects.toThrow(/only accepts unsigned transactions/);
  });

  it('rejects versioned review without an authenticated ALT snapshot and RPC', async () => {
    const { command } = selfDescribedCommand('atomic_fill');
    await expect(
      validateReviewedTransactionCommand(
        { ...command, transactionKind: 'versioned' },
        1_900_000_000n,
      ),
    ).rejects.toMatchObject({
      code: 'ADDRESS_LOOKUP_REQUIRED',
      message: expect.stringMatching(/complete lookup snapshot and configured RPC/),
    });
  });

  it('authenticates a frozen activated ALT and exact resolved v0 intent', async () => {
    const fixture = await versionedAtomicCommand();
    await expect(
      validateReviewedTransactionCommand(fixture.command, 1_900_000_000n, {
        rpcUrl: 'http://127.0.0.1:8899',
        fetch: vi
          .fn<typeof fetch>()
          .mockResolvedValue(altRpcResponse({ addresses: fixture.addresses })),
      }),
    ).resolves.toMatchObject({
      action: 'atomic_fill',
      walletPayload: { transactionKind: 'versioned' },
    });
  });

  it('rejects mutable, same-slot, and content-raced lookup tables', async () => {
    const fixture = await versionedAtomicCommand();
    for (const response of [
      altRpcResponse({ addresses: fixture.addresses, authority: key(81) }),
      altRpcResponse({ addresses: fixture.addresses, contextSlot: 10, lastExtendedSlot: 10 }),
      altRpcResponse({ addresses: [key(99), ...fixture.addresses.slice(1)] }),
    ]) {
      await expect(
        validateReviewedTransactionCommand(fixture.command, 1_900_000_000n, {
          rpcUrl: 'http://127.0.0.1:8899',
          fetch: vi.fn<typeof fetch>().mockResolvedValue(response),
        }),
      ).rejects.toMatchObject({ code: 'ADDRESS_LOOKUP_MISMATCH' });
    }
  });

  it('rejects a self-described lookup list outside maker-known policy before RPC', async () => {
    const fixture = await versionedAtomicCommand();
    const fetchMock = vi.fn<typeof fetch>();
    await expect(
      validateReviewedTransactionCommand(
        {
          ...fixture.command,
          review: {
            ...fixture.command.review,
            lookupTable: {
              ...fixture.command.review.lookupTable,
              addresses: [
                key(99).toBase58(),
                ...fixture.command.review.lookupTable.addresses.slice(1),
              ],
            },
          },
        },
        1_900_000_000n,
        { rpcUrl: 'http://127.0.0.1:8899', fetch: fetchMock },
      ),
    ).rejects.toMatchObject({ code: 'ADDRESS_LOOKUP_MISMATCH' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a transaction referencing the wrong table and reviewed-data tampering', async () => {
    const expectedTable = key(80);
    const wrongTableFixture = await versionedAtomicCommand(key(84));
    await expect(
      validateReviewedTransactionCommand(
        {
          ...wrongTableFixture.command,
          review: {
            ...wrongTableFixture.command.review,
            lookupTable: {
              ...wrongTableFixture.command.review.lookupTable,
              address: expectedTable.toBase58(),
            },
          },
        },
        1_900_000_000n,
        {
          rpcUrl: 'http://127.0.0.1:8899',
          fetch: vi
            .fn<typeof fetch>()
            .mockResolvedValue(altRpcResponse({ addresses: wrongTableFixture.addresses })),
        },
      ),
    ).rejects.toMatchObject({ code: 'ADDRESS_LOOKUP_MISMATCH' });

    const fixture = await versionedAtomicCommand();
    const tamperedInstructions = fixture.command.review.instructions.map((instruction, index) =>
      index === fixture.command.review.instructions.length - 2
        ? { ...instruction, dataBase64: bytesToBase64(new Uint8Array(160).fill(7)) }
        : instruction,
    );
    await expect(
      validateReviewedTransactionCommand(
        {
          ...fixture.command,
          review: { ...fixture.command.review, instructions: tamperedInstructions },
        },
        1_900_000_000n,
        {
          rpcUrl: 'http://127.0.0.1:8899',
          fetch: vi
            .fn<typeof fetch>()
            .mockResolvedValue(altRpcResponse({ addresses: fixture.addresses })),
        },
      ),
    ).rejects.toMatchObject({ code: expect.stringMatching(/INTENT_MISMATCH|INVALID_SIGNATURE/) });
  });
});
