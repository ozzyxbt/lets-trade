import { createHash } from 'node:crypto';

import {
  bytesToBase64,
  decodeBase58Bytes,
  decodeCanonicalOffer,
  encodeCanonicalOffer,
  type CanonicalOfferInput,
} from '@desk/domain';
import {
  AllowlistKind,
  BPF_LOADER_UPGRADEABLE_PROGRAM_ID,
  deriveOfferCreationAtomicFillLookupAddresses,
} from '@desk/solana-client';
import { AddressLookupTableProgram, PublicKey } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';

import { deriveSettlementAuthority, SolanaRpcOfferChainValidator } from './chain-validator.js';

const ADDRESS = [
  '11111111111111111111111111111111',
  '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi',
  '8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR',
  'CktRuQ2mttgRGkXJtyksdKHjUdc2C4TgDzyB98oEzy8',
  'GgBaCs3NCBuZN12kCJgAW63ydqohFkHEdfdEXBPzLHq',
  'LbUiWL3xVV8hTFYBVdbTNrpDo41NKS6o3LHHuDzjfcY',
  'QWmroo4YnnMqYW3cnxWkFdaTxGD3P7vMSzwMHGbUzwF',
  'US517G5965aydkZ46HS38QLi7UQiSojurfbQfKCELFx',
] as const;
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const METADATA_PROGRAM = 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s';
const PROGRAM_ID = ADDRESS[1];
const MAKER = ADDRESS[2];
const GET_MINT = ADDRESS[3];
const GIVE_MINT = ADDRESS[4];
const GIVE_SOURCE = ADDRESS[5];
const USDC_SOURCE = ADDRESS[0];
const GENESIS_HASH = ADDRESS[6];
const USDC_MINT = ADDRESS[7];
const LOOKUP_TABLE = new PublicKey(new Uint8Array(32).fill(9)).toBase58();
const WRONG_LOOKUP_ADDRESS = new PublicKey(new Uint8Array(32).fill(11)).toBase58();

function discriminator(name: string): Uint8Array {
  return createHash('sha256').update(`account:${name}`).digest().subarray(0, 8);
}

function u16(value: number): Uint8Array {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16LE(value);
  return bytes;
}

function u64(value: bigint): Uint8Array {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(value);
  return bytes;
}

function u32(value: number): Uint8Array {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
}

function borshString(value: string): Uint8Array {
  const bytes = Buffer.from(value, 'utf8');
  return Buffer.concat([u32(bytes.length), bytes]);
}

function accountBytes(...parts: readonly Uint8Array[]): string {
  return bytesToBase64(Buffer.concat(parts.map((part) => Buffer.from(part))));
}

function lookupTableBytes(
  options: {
    readonly mutable?: boolean | undefined;
    readonly wrongContents?: boolean | undefined;
    readonly lastExtendedSlot?: bigint;
    readonly collectionAuthorization?: boolean;
  } = {},
): string {
  const expected = options.collectionAuthorization ? COLLECTION_LOOKUP_ADDRESSES : LOOKUP_ADDRESSES;
  const addresses = options.wrongContents
    ? [...expected.slice(0, -1), WRONG_LOOKUP_ADDRESS]
    : expected;
  const bytes = Buffer.alloc(56 + addresses.length * 32);
  bytes.writeUInt32LE(1, 0);
  bytes.writeBigUInt64LE(0xffff_ffff_ffff_ffffn, 4);
  bytes.writeBigUInt64LE(options.lastExtendedSlot ?? 99n, 12);
  bytes.writeUInt8(0, 20);
  bytes.writeUInt8(options.mutable ? 1 : 0, 21);
  if (options.mutable) Buffer.from(decodeBase58Bytes(MAKER, 32)).copy(bytes, 22);
  addresses.forEach((address, index) => {
    Buffer.from(decodeBase58Bytes(address, 32)).copy(bytes, 56 + index * 32);
  });
  return bytesToBase64(bytes);
}

function programPdaBump(seeds: readonly Uint8Array[]): number {
  return PublicKey.findProgramAddressSync(
    seeds.map((seed) => Buffer.from(seed)),
    new PublicKey(PROGRAM_ID),
  )[1];
}

function protocolConfigBytes(): string {
  return accountBytes(
    discriminator('ProtocolConfig'),
    decodeBase58Bytes(ADDRESS[0], 32),
    Uint8Array.of(0),
    u16(0),
    decodeBase58Bytes(USDC_MINT, 32),
    decodeBase58Bytes(GENESIS_HASH, 32),
    decodeBase58Bytes(TOKEN_PROGRAM, 32),
    decodeBase58Bytes(ADDRESS[0], 32),
    Uint8Array.of(1),
    u16(4),
    Uint8Array.of(programPdaBump([Buffer.from('config')])),
  );
}

function makerStateBytes(): string {
  return accountBytes(
    discriminator('MakerState'),
    decodeBase58Bytes(MAKER, 32),
    u64(0n),
    Uint8Array.of(
      programPdaBump([Buffer.from('maker'), Buffer.from(decodeBase58Bytes(MAKER, 32))]),
    ),
  );
}

function allowlistBytes(key: string, kind: 0 | 1 = 1): string {
  return accountBytes(
    discriminator('AllowlistEntry'),
    Uint8Array.of(kind),
    decodeBase58Bytes(key, 32),
    Uint8Array.of(1),
    u16(1),
    decodeBase58Bytes(ADDRESS[0], 32),
    Uint8Array.of(
      programPdaBump([
        Buffer.from('allow'),
        Buffer.from([kind]),
        Buffer.from(decodeBase58Bytes(key, 32)),
      ]),
    ),
  );
}

function metadataBytes(
  mint: string,
  options: { readonly tokenStandard?: number | null; readonly collection?: string } = {},
): string {
  const tokenStandard = options.tokenStandard === undefined ? 0 : options.tokenStandard;
  return accountBytes(
    Uint8Array.of(4),
    decodeBase58Bytes(ADDRESS[0], 32),
    decodeBase58Bytes(mint, 32),
    borshString('Desk NFT'),
    borshString('DESK'),
    borshString('https://example.test/metadata.json'),
    u16(0),
    Uint8Array.of(0),
    Uint8Array.of(0),
    Uint8Array.of(1),
    Uint8Array.of(0),
    tokenStandard === null ? Uint8Array.of(0) : Uint8Array.of(1, tokenStandard),
    options.collection === undefined
      ? Uint8Array.of(0)
      : Buffer.concat([Uint8Array.of(1, 1), decodeBase58Bytes(options.collection, 32)]),
  );
}

function rawAccount(data: string, owner: string = PROGRAM_ID, executable = false) {
  return { owner, executable, data: [data, 'base64'] as const };
}

function claimableSystemPda() {
  return rawAccount('', ADDRESS[0]);
}

function parsedAccount(owner: string, type: string, info: object) {
  return {
    owner,
    executable: false,
    data: { program: 'spl-token', parsed: { type, info } },
  };
}

function offer(options: { readonly usdc?: boolean } = {}) {
  const input: CanonicalOfferInput = {
    version: 1,
    chain: 'solana',
    clusterGenesisHash: GENESIS_HASH,
    programId: PROGRAM_ID,
    maker: MAKER,
    taker: null,
    get: [{ type: 'nft', mint: GET_MINT, tokenProgram: TOKEN_PROGRAM, amount: '1' }],
    give: [
      { type: 'nft', mint: GIVE_MINT, tokenProgram: TOKEN_PROGRAM, amount: '1' },
      ...(options.usdc
        ? [{ type: 'spl_token' as const, mint: USDC_MINT, amountBaseUnits: '10' }]
        : []),
    ],
    expiryUnix: '2000000100',
    nonce: '0',
    salt: '12'.repeat(32),
  };
  return decodeCanonicalOffer(encodeCanonicalOffer(input));
}

const LOOKUP_ADDRESSES = (
  await deriveOfferCreationAtomicFillLookupAddresses({
    programId: PROGRAM_ID,
    expectedClusterGenesisHash: GENESIS_HASH,
    canonicalOffer: encodeCanonicalOffer(offer()),
    targetNftAllowlist: { kind: AllowlistKind.Mint, key: GET_MINT },
    giveNfts: [
      {
        source: GIVE_SOURCE,
        mint: GIVE_MINT,
        allowlist: { kind: AllowlistKind.Mint, key: GIVE_MINT },
      },
    ],
  })
).map((address) => address.toBase58());

const COLLECTION_LOOKUP_ADDRESSES = (
  await deriveOfferCreationAtomicFillLookupAddresses({
    programId: PROGRAM_ID,
    expectedClusterGenesisHash: GENESIS_HASH,
    canonicalOffer: encodeCanonicalOffer(offer()),
    targetNftAllowlist: { kind: AllowlistKind.VerifiedCollection, key: USDC_MINT },
    giveNfts: [
      {
        source: GIVE_SOURCE,
        mint: GIVE_MINT,
        allowlist: { kind: AllowlistKind.VerifiedCollection, key: USDC_MINT },
      },
    ],
  })
).map((address) => address.toBase58());

function rpcFetch(
  options: {
    readonly genesisHash?: string;
    readonly fillReceiptExists?: boolean;
    readonly dustReceipts?: boolean;
    readonly invalidFillPda?: boolean;
    readonly collectionAuthorization?: boolean;
    readonly directAndCollectionAuthorization?: boolean;
    readonly metadataTokenStandard?: number | null;
    readonly missingMetadata?: boolean;
    readonly programExecutable?: boolean;
    readonly wrongProgramOwner?: boolean;
    readonly missingProtocolConfig?: boolean;
    readonly usdcSupply?: string;
    readonly usdcDecimals?: number;
    readonly lookupMissing?: boolean;
    readonly lookupMutable?: boolean;
    readonly lookupWrongContents?: boolean;
    readonly lookupSameSlot?: boolean;
    readonly finalizedSlot?: number;
    readonly sourceRevokedAtSlot?: number;
  } = {},
): typeof globalThis.fetch {
  return async (_input, init) => {
    const request = JSON.parse(String(init?.body)) as {
      readonly id: number;
      readonly method: string;
      readonly params: readonly unknown[];
    };
    let result: unknown;
    switch (request.method) {
      case 'getHealth':
        result = 'ok';
        break;
      case 'getGenesisHash':
        result = options.genesisHash ?? GENESIS_HASH;
        break;
      case 'getMultipleAccounts': {
        const configuration = request.params[1] as {
          readonly encoding: string;
          readonly minContextSlot?: number;
        };
        const contextSlot = (baseline: number) =>
          Math.max(baseline, configuration.minContextSlot ?? 0);
        if (configuration.encoding === 'base64') {
          const addresses = request.params[0] as readonly string[];
          if (addresses[0] === PROGRAM_ID && addresses.length === 2) {
            result = {
              context: { slot: contextSlot(98) },
              value: [
                rawAccount(
                  '',
                  options.wrongProgramOwner
                    ? ADDRESS[0]
                    : BPF_LOADER_UPGRADEABLE_PROGRAM_ID.toBase58(),
                  options.programExecutable ?? true,
                ),
                options.missingProtocolConfig ? null : rawAccount(protocolConfigBytes()),
              ],
            };
          } else if (addresses.length === 1 && addresses[0] === LOOKUP_TABLE) {
            result = {
              context: { slot: contextSlot(100) },
              value: [
                options.lookupMissing
                  ? null
                  : rawAccount(
                      lookupTableBytes({
                        mutable: options.lookupMutable,
                        wrongContents: options.lookupWrongContents,
                        lastExtendedSlot: options.lookupSameSlot ? 100n : 99n,
                        collectionAuthorization:
                          options.collectionAuthorization === true &&
                          options.directAndCollectionAuthorization !== true,
                      }),
                      AddressLookupTableProgram.programId.toBase58(),
                    ),
              ],
            };
          } else if (addresses.length === 2) {
            const metadataOptions = {
              ...(options.metadataTokenStandard === undefined
                ? {}
                : { tokenStandard: options.metadataTokenStandard }),
              ...(options.collectionAuthorization || options.directAndCollectionAuthorization
                ? { collection: USDC_MINT }
                : {}),
            };
            result = {
              context: { slot: contextSlot(99) },
              value: [
                options.missingMetadata
                  ? null
                  : rawAccount(metadataBytes(GET_MINT, metadataOptions), METADATA_PROGRAM),
                rawAccount(metadataBytes(GIVE_MINT, metadataOptions), METADATA_PROGRAM),
              ],
            };
          } else {
            const fillReceipt = options.fillReceiptExists
              ? rawAccount(protocolConfigBytes())
              : options.invalidFillPda
                ? rawAccount('AQ==', ADDRESS[0])
                : options.dustReceipts
                  ? claimableSystemPda()
                  : null;
            const cancelReceipt = options.dustReceipts ? claimableSystemPda() : null;
            const allowlists =
              options.collectionAuthorization || options.directAndCollectionAuthorization
                ? [
                    options.directAndCollectionAuthorization
                      ? rawAccount(allowlistBytes(GET_MINT))
                      : claimableSystemPda(),
                    rawAccount(allowlistBytes(USDC_MINT, 0)),
                    options.directAndCollectionAuthorization
                      ? rawAccount(allowlistBytes(GIVE_MINT))
                      : claimableSystemPda(),
                    rawAccount(allowlistBytes(USDC_MINT, 0)),
                  ]
                : [rawAccount(allowlistBytes(GET_MINT)), rawAccount(allowlistBytes(GIVE_MINT))];
            result = {
              context: { slot: contextSlot(100) },
              value: [
                rawAccount(
                  '',
                  options.wrongProgramOwner
                    ? ADDRESS[0]
                    : BPF_LOADER_UPGRADEABLE_PROGRAM_ID.toBase58(),
                  options.programExecutable ?? true,
                ),
                rawAccount(protocolConfigBytes()),
                rawAccount(makerStateBytes()),
                fillReceipt,
                cancelReceipt,
                ...allowlists,
              ],
            };
          }
        } else {
          const addresses = request.params[0] as readonly string[];
          if (addresses.length === 1 && addresses[0] === USDC_MINT) {
            result = {
              context: { slot: contextSlot(98) },
              value: [
                parsedAccount(TOKEN_PROGRAM, 'mint', {
                  supply: options.usdcSupply ?? '1000000',
                  decimals: options.usdcDecimals ?? 6,
                }),
              ],
            };
            break;
          }
          const parsedContextSlot = contextSlot(100);
          result = {
            context: { slot: parsedContextSlot },
            value: addresses.map((address) => {
              if (address === GET_MINT || address === GIVE_MINT) {
                return parsedAccount(TOKEN_PROGRAM, 'mint', { supply: '1', decimals: 0 });
              }
              if (address === USDC_MINT) {
                return parsedAccount(TOKEN_PROGRAM, 'mint', {
                  supply: options.usdcSupply ?? '1000000',
                  decimals: options.usdcDecimals ?? 6,
                });
              }
              if (address === GIVE_SOURCE) {
                return parsedAccount(TOKEN_PROGRAM, 'account', {
                  mint: GIVE_MINT,
                  owner: MAKER,
                  state: 'initialized',
                  tokenAmount: { amount: '1', decimals: 0 },
                  delegate:
                    options.sourceRevokedAtSlot !== undefined &&
                    parsedContextSlot >= options.sourceRevokedAtSlot
                      ? undefined
                      : deriveSettlementAuthority(PROGRAM_ID),
                  delegatedAmount: { amount: '1', decimals: 0 },
                });
              }
              if (address === USDC_SOURCE) {
                return parsedAccount(TOKEN_PROGRAM, 'account', {
                  mint: USDC_MINT,
                  owner: MAKER,
                  state: 'initialized',
                  tokenAmount: { amount: '10', decimals: options.usdcDecimals ?? 6 },
                  delegate: deriveSettlementAuthority(PROGRAM_ID),
                  delegatedAmount: { amount: '10', decimals: options.usdcDecimals ?? 6 },
                });
              }
              throw new Error(`Unexpected parsed account ${address}`);
            }),
          };
        }
        break;
      }
      case 'getSlot':
        result = options.finalizedSlot ?? 100;
        break;
      case 'getBlockTime':
        result = 2_000_000_000;
        break;
      default:
        throw new Error(`Unexpected RPC method ${request.method}`);
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
}

function validator(fetch: typeof globalThis.fetch) {
  return new SolanaRpcOfferChainValidator({
    rpcUrl: 'https://rpc.invalid',
    programId: PROGRAM_ID,
    clusterGenesisHash: GENESIS_HASH,
    usdcMint: USDC_MINT,
    maxGiveNfts: 4,
    allowedTokenPrograms: [TOKEN_PROGRAM],
    fetch,
    now: () => new Date('2026-08-24T00:00:00.000Z'),
  });
}

describe('SolanaRpcOfferChainValidator', () => {
  it('reports healthy only when RPC health and genesis both match', async () => {
    await expect(validator(rpcFetch()).checkHealth()).resolves.toBe(true);
    await expect(validator(rpcFetch({ genesisHash: ADDRESS[0] })).checkHealth()).resolves.toBe(
      false,
    );
    await expect(validator(rpcFetch({ programExecutable: false })).checkHealth()).resolves.toBe(
      false,
    );
    await expect(validator(rpcFetch({ wrongProgramOwner: true })).checkHealth()).resolves.toBe(
      false,
    );
    await expect(validator(rpcFetch({ missingProtocolConfig: true })).checkHealth()).resolves.toBe(
      false,
    );
    await expect(
      validator(rpcFetch({ usdcSupply: '1', usdcDecimals: 0 })).checkHealth(),
    ).resolves.toBe(false);
  });

  it('validates direct mint allowlists and Metaplex metadata from finalized accounts', async () => {
    await expect(
      validator(rpcFetch()).validateForCreation({
        offer: offer(),
        sourceAccounts: { giveNfts: [{ mint: GIVE_MINT, tokenAccount: GIVE_SOURCE }] },
      }),
    ).resolves.toEqual({
      checkedAt: '2026-08-24T00:00:00.000Z',
      checkedSlot: '100',
      chainUnix: '2000000000',
      minNonce: '0',
      usdcDecimals: null,
    });
  });

  it('rejects source state revoked at the finalized floor instead of overclaiming a newer slot', async () => {
    await expect(
      validator(rpcFetch({ finalizedSlot: 101, sourceRevokedAtSlot: 101 })).validateForCreation({
        offer: offer(),
        sourceAccounts: { giveNfts: [{ mint: GIVE_MINT, tokenAccount: GIVE_SOURCE }] },
      }),
    ).rejects.toMatchObject({ code: 'OFFER_STALE_DELEGATE', retryable: false });
  });

  it('rejects creation when the settlement program is no longer executable at the snapshot', async () => {
    await expect(
      validator(rpcFetch({ programExecutable: false })).validateForCreation({
        offer: offer(),
        sourceAccounts: { giveNfts: [{ mint: GIVE_MINT, tokenAccount: GIVE_SOURCE }] },
      }),
    ).rejects.toMatchObject({ code: 'PROGRAM_NOT_EXECUTABLE', retryable: false });
    await expect(
      validator(rpcFetch({ wrongProgramOwner: true })).validateForCreation({
        offer: offer(),
        sourceAccounts: { giveNfts: [{ mint: GIVE_MINT, tokenAccount: GIVE_SOURCE }] },
      }),
    ).rejects.toMatchObject({ code: 'PROGRAM_NOT_EXECUTABLE', retryable: false });
  });

  it('authenticates the exact frozen lookup-table snapshot at a later finalized slot', async () => {
    const input = {
      offer: offer(),
      sourceAccounts: { giveNfts: [{ mint: GIVE_MINT, tokenAccount: GIVE_SOURCE }] },
      lookupTable: { address: LOOKUP_TABLE, addresses: [...LOOKUP_ADDRESSES] },
    };
    await expect(validator(rpcFetch()).validateForCreation(input)).resolves.toMatchObject({
      checkedSlot: '100',
    });
    await expect(
      validator(rpcFetch({ collectionAuthorization: true })).validateForCreation({
        ...input,
        lookupTable: { address: LOOKUP_TABLE, addresses: COLLECTION_LOOKUP_ADDRESSES },
      }),
    ).resolves.toMatchObject({ checkedSlot: '100' });
    await expect(
      validator(rpcFetch({ directAndCollectionAuthorization: true })).validateForCreation(input),
    ).resolves.toMatchObject({ checkedSlot: '100' });
    await expect(
      validator(rpcFetch({ lookupMutable: true })).validateForCreation(input),
    ).rejects.toMatchObject({ code: 'ADDRESS_LOOKUP_INVALID', retryable: false });
    await expect(
      validator(rpcFetch({ lookupWrongContents: true })).validateForCreation(input),
    ).rejects.toMatchObject({ code: 'ADDRESS_LOOKUP_INVALID', retryable: false });
    await expect(
      validator(rpcFetch()).validateForCreation({
        ...input,
        lookupTable: {
          address: LOOKUP_TABLE,
          addresses: [LOOKUP_ADDRESSES[1]!, LOOKUP_ADDRESSES[0]!, ...LOOKUP_ADDRESSES.slice(2)],
        },
      }),
    ).rejects.toMatchObject({ code: 'ADDRESS_LOOKUP_INVALID', retryable: false });
    await expect(
      validator(rpcFetch({ lookupSameSlot: true })).validateForCreation(input),
    ).rejects.toMatchObject({ code: 'ADDRESS_LOOKUP_NOT_READY', retryable: true });
    await expect(
      validator(rpcFetch({ lookupMissing: true })).validateForCreation(input),
    ).rejects.toMatchObject({ code: 'ADDRESS_LOOKUP_NOT_READY', retryable: true });
  });

  it('rejects programmable NFTs and missing metadata even when the mint is directly allowlisted', async () => {
    await expect(
      validator(rpcFetch({ metadataTokenStandard: 4 })).validateForCreation({
        offer: offer(),
        sourceAccounts: { giveNfts: [{ mint: GIVE_MINT, tokenAccount: GIVE_SOURCE }] },
      }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_TOKEN_STANDARD' });
    await expect(
      validator(rpcFetch({ missingMetadata: true })).validateForCreation({
        offer: offer(),
        sourceAccounts: { giveNfts: [{ mint: GIVE_MINT, tokenAccount: GIVE_SOURCE }] },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_NFT_METADATA' });
  });

  it('accepts collection authorization and receipts when unused PDAs are system-owned dust', async () => {
    await expect(
      validator(
        rpcFetch({ collectionAuthorization: true, dustReceipts: true }),
      ).validateForCreation({
        offer: offer(),
        sourceAccounts: { giveNfts: [{ mint: GIVE_MINT, tokenAccount: GIVE_SOURCE }] },
      }),
    ).resolves.toMatchObject({ checkedSlot: '100' });
  });

  it('rejects a system-owned optional PDA when it contains data', async () => {
    await expect(
      validator(rpcFetch({ invalidFillPda: true })).validateForCreation({
        offer: offer(),
        sourceAccounts: { giveNfts: [{ mint: GIVE_MINT, tokenAccount: GIVE_SOURCE }] },
      }),
    ).rejects.toMatchObject({ code: 'CHAIN_ACCOUNT_INVALID' });
  });

  it('rejects a wrong RPC cluster before accepting projected or account data', async () => {
    await expect(
      validator(rpcFetch({ genesisHash: ADDRESS[0] })).validateForCreation({
        offer: offer(),
        sourceAccounts: { giveNfts: [{ mint: GIVE_MINT, tokenAccount: GIVE_SOURCE }] },
      }),
    ).rejects.toMatchObject({ code: 'WRONG_RPC_CLUSTER' });
  });

  it('rejects an NFT-like configured USDC mint exactly like the onchain program', async () => {
    await expect(
      validator(rpcFetch({ usdcSupply: '1', usdcDecimals: 0 })).validateForCreation({
        offer: offer({ usdc: true }),
        sourceAccounts: {
          giveNfts: [{ mint: GIVE_MINT, tokenAccount: GIVE_SOURCE }],
          usdcTokenAccount: USDC_SOURCE,
        },
      }),
    ).rejects.toMatchObject({ code: 'USDC_MINT_INVALID' });
  });

  it('rejects an offer hash that already has a finalized fill receipt', async () => {
    await expect(
      validator(rpcFetch({ fillReceiptExists: true })).validateForCreation({
        offer: offer(),
        sourceAccounts: { giveNfts: [{ mint: GIVE_MINT, tokenAccount: GIVE_SOURCE }] },
      }),
    ).rejects.toMatchObject({
      code: 'OFFER_ALREADY_SETTLED',
    });
  });
});
