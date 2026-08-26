import { bytesToBase64, encodeCanonicalOffer } from '@desk/domain';
import {
  AddressLookupTableInstruction,
  AddressLookupTableProgram,
  type PublicKey,
} from '@solana/web3.js';
import { describe, expect, it, vi } from 'vitest';

import {
  ADDRESS_LOOKUP_TABLE_EXTEND_CHUNK_SIZE,
  deriveAtomicFillMakerKnownLookupAddresses,
  loadFrozenAddressLookupTableForSigning,
  loadReviewedAddressLookupTable,
  planFrozenAddressLookupTableLifecycle,
} from './alt.js';
import { AllowlistKind, CLASSIC_TOKEN_PROGRAM_ID } from './constants.js';
import { buildAtomicFillInstructionSequence } from './instructions.js';
import { deriveAssociatedTokenAddress } from './token.js';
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

const TABLE = key(81);
const AUTHORITY = key(82);
const U64_MAX = 0xffff_ffff_ffff_ffffn;

function altAccountData(input: {
  addresses: readonly PublicKey[];
  authority?: PublicKey;
  deactivationSlot?: bigint;
  lastExtendedSlot?: number;
  lastExtendedStartIndex?: number;
}): Uint8Array {
  const bytes = new Uint8Array(56 + input.addresses.length * 32);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 1, true);
  view.setBigUint64(4, input.deactivationSlot ?? U64_MAX, true);
  view.setBigUint64(12, BigInt(input.lastExtendedSlot ?? 100), true);
  bytes[20] = input.lastExtendedStartIndex ?? 0;
  if (input.authority !== undefined) {
    bytes[21] = 1;
    bytes.set(input.authority.toBytes(), 22);
  }
  input.addresses.forEach((address, index) => bytes.set(address.toBytes(), 56 + index * 32));
  return bytes;
}

function rpcResponse(
  input: {
    addresses?: readonly PublicKey[];
    authority?: PublicKey;
    owner?: string;
    executable?: boolean;
    contextSlot?: number;
    deactivationSlot?: bigint;
    lastExtendedSlot?: number;
    value?: 'missing';
  } = {},
): Response {
  const value =
    input.value === 'missing'
      ? null
      : {
          executable: input.executable ?? false,
          owner: input.owner ?? AddressLookupTableProgram.programId.toBase58(),
          data: [
            bytesToBase64(
              altAccountData({
                addresses: input.addresses ?? [key(90), key(91)],
                ...(input.authority === undefined ? {} : { authority: input.authority }),
                ...(input.deactivationSlot === undefined
                  ? {}
                  : { deactivationSlot: input.deactivationSlot }),
                ...(input.lastExtendedSlot === undefined
                  ? {}
                  : { lastExtendedSlot: input.lastExtendedSlot }),
              }),
            ),
            'base64',
          ],
        };
  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      result: { context: { slot: input.contextSlot ?? 101 }, value },
    }),
    { headers: { 'content-type': 'application/json' } },
  );
}

describe('deterministic ALT lifecycle planning', () => {
  it('plans deterministic create, bounded extends, and freeze as separate steps', () => {
    const addresses = Array.from({ length: 45 }, (_, index) => key(index + 100));
    const first = planFrozenAddressLookupTableLifecycle({
      authority: AUTHORITY,
      payer: MAKER,
      recentSlot: 123n,
      makerKnownAddresses: addresses,
    });
    const second = planFrozenAddressLookupTableLifecycle({
      authority: AUTHORITY,
      payer: MAKER,
      recentSlot: 123n,
      makerKnownAddresses: addresses,
    });

    expect(first.tableAddress.equals(second.tableAddress)).toBe(true);
    expect(first.steps.map((step) => step.kind)).toEqual([
      'create',
      'extend',
      'extend',
      'extend',
      'freeze',
    ]);
    expect(first.steps.map((step) => step.expectedAddressCount)).toEqual([0, 20, 40, 45, 45]);
    expect(ADDRESS_LOOKUP_TABLE_EXTEND_CHUNK_SIZE).toBe(20);
    expect(
      first.steps
        .flatMap((step) => step.instructions)
        .map((instruction) => AddressLookupTableInstruction.decodeInstructionType(instruction)),
    ).toEqual([
      'CreateLookupTable',
      'ExtendLookupTable',
      'ExtendLookupTable',
      'ExtendLookupTable',
      'FreezeLookupTable',
    ]);
    const extendCounts = first.steps
      .filter((step) => step.kind === 'extend')
      .map(
        (step) =>
          AddressLookupTableInstruction.decodeExtendLookupTable(step.instructions[0]!).addresses
            .length,
      );
    expect(extendCounts).toEqual([20, 20, 5]);
    expect(
      first.steps
        .flatMap((step) => step.instructions)
        .map((instruction) => [
          instruction.programId.toBase58(),
          bytesToBase64(new Uint8Array(instruction.data)),
          instruction.keys.map((account) => account.pubkey.toBase58()),
        ]),
    ).toEqual(
      second.steps
        .flatMap((step) => step.instructions)
        .map((instruction) => [
          instruction.programId.toBase58(),
          bytesToBase64(new Uint8Array(instruction.data)),
          instruction.keys.map((account) => account.pubkey.toBase58()),
        ]),
    );
  });

  it('rejects duplicate, empty, and over-capacity maker-known address plans', () => {
    const base = { authority: AUTHORITY, payer: MAKER, recentSlot: 123n };
    expect(() =>
      planFrozenAddressLookupTableLifecycle({ ...base, makerKnownAddresses: [] }),
    ).toThrowError(expect.objectContaining({ code: 'ADDRESS_LOOKUP_MISMATCH' }));
    expect(() =>
      planFrozenAddressLookupTableLifecycle({
        ...base,
        makerKnownAddresses: [key(1), key(1)],
      }),
    ).toThrowError(expect.objectContaining({ code: 'ADDRESS_LOOKUP_MISMATCH' }));
    expect(() =>
      planFrozenAddressLookupTableLifecycle({
        ...base,
        makerKnownAddresses: Array.from({ length: 257 }, (_, index) => key(index)),
      }),
    ).toThrowError(expect.objectContaining({ code: 'ADDRESS_LOOKUP_MISMATCH' }));
  });
});

describe('maker-known atomic-fill lookup policy', () => {
  it('excludes the accept-time target source and taker destinations by role', async () => {
    const giveMint = key(41);
    const getSource = key(20);
    const getDestination = deriveAssociatedTokenAddress({ owner: MAKER, mint: GET_MINT });
    const giveSource = key(22);
    const giveDestination = deriveAssociatedTokenAddress({ owner: TAKER, mint: giveMint });
    const usdcSource = key(26);
    const usdcDestination = deriveAssociatedTokenAddress({ owner: TAKER, mint: USDC_MINT });
    const canonicalOffer = encodeCanonicalOffer({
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
        { type: 'spl_token', mint: USDC_MINT.toBase58(), amountBaseUnits: '1' },
      ],
      expiryUnix: '2147483647',
      nonce: '7',
      salt: 'ab'.repeat(32),
    });
    const instructions = await buildAtomicFillInstructionSequence({
      programId: PROGRAM,
      expectedClusterGenesisHash: CLUSTER,
      canonicalOffer,
      makerSignature: SIGNATURE,
      accounts: {
        taker: TAKER,
        getNft: {
          source: getSource,
          destination: getDestination,
          mint: GET_MINT,
          allowlist: { kind: AllowlistKind.Mint, key: GET_MINT },
        },
        giveNfts: [
          {
            source: giveSource,
            destination: giveDestination,
            mint: giveMint,
            allowlist: { kind: AllowlistKind.Mint, key: giveMint },
          },
        ],
        usdc: { source: usdcSource, destination: usdcDestination, mint: USDC_MINT },
      },
    });
    const addresses = deriveAtomicFillMakerKnownLookupAddresses({
      payer: TAKER,
      instructions,
      canonicalOffer,
    });
    const encoded = new Set(addresses.map((address) => address.toBase58()));
    expect(encoded.has(getSource.toBase58())).toBe(false);
    expect(encoded.has(giveDestination.toBase58())).toBe(false);
    expect(encoded.has(usdcDestination.toBase58())).toBe(false);
    expect(encoded.has(TAKER.toBase58())).toBe(false);
    expect(encoded.has(getDestination.toBase58())).toBe(true);
    expect(encoded.has(giveSource.toBase58())).toBe(true);
    expect(encoded.has(usdcSource.toBase58())).toBe(true);
  });
});

describe('finalized RPC ALT authentication', () => {
  const addresses = [key(90), key(91)];
  const snapshot = { address: TABLE, addresses };

  it('loads exact frozen contents after activation and pins finalized RPC options', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(rpcResponse());
    const reviewed = await loadFrozenAddressLookupTableForSigning({
      rpcUrl: 'http://127.0.0.1:8899',
      snapshot,
      minContextSlot: 99,
      fetch: fetchMock,
    });
    expect(reviewed.account.key.equals(TABLE)).toBe(true);
    expect(reviewed.observedSlot).toBe(101);
    expect(reviewed.account.state.authority).toBeUndefined();
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as {
      method: string;
      params: [string, Record<string, unknown>];
    };
    expect(body).toMatchObject({
      method: 'getAccountInfo',
      params: [
        TABLE.toBase58(),
        { encoding: 'base64', commitment: 'finalized', minContextSlot: 99 },
      ],
    });
  });

  it.each([
    ['missing', rpcResponse({ value: 'missing' }), 'ADDRESS_LOOKUP_REQUIRED'],
    ['wrong owner', rpcResponse({ owner: key(3).toBase58() }), 'ADDRESS_LOOKUP_MISMATCH'],
    ['executable', rpcResponse({ executable: true }), 'ADDRESS_LOOKUP_MISMATCH'],
    ['wrong content', rpcResponse({ addresses: [key(90), key(92)] }), 'ADDRESS_LOOKUP_MISMATCH'],
    ['mutable', rpcResponse({ authority: AUTHORITY }), 'ADDRESS_LOOKUP_MISMATCH'],
    ['deactivated', rpcResponse({ deactivationSlot: 100n }), 'ADDRESS_LOOKUP_MISMATCH'],
    [
      'not activated',
      rpcResponse({ contextSlot: 100, lastExtendedSlot: 100 }),
      'ADDRESS_LOOKUP_MISMATCH',
    ],
  ] as const)('rejects %s table state', async (_label, response, code) => {
    await expect(
      loadFrozenAddressLookupTableForSigning({
        rpcUrl: 'http://127.0.0.1:8899',
        snapshot,
        fetch: vi.fn<typeof fetch>().mockResolvedValue(response),
      }),
    ).rejects.toMatchObject({ code });
  });

  it('rejects an authority different from the lifecycle authority', async () => {
    await expect(
      loadReviewedAddressLookupTable({
        rpcUrl: 'http://127.0.0.1:8899',
        snapshot,
        authorityRequirement: { kind: 'authority', authority: AUTHORITY },
        fetch: vi.fn<typeof fetch>().mockResolvedValue(rpcResponse({ authority: key(83) })),
      }),
    ).rejects.toMatchObject({ code: 'ADDRESS_LOOKUP_MISMATCH' });
  });
});
