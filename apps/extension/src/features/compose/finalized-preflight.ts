import {
  base64ToBytes,
  bytesEqual,
  encodeBase58,
  hashCanonicalOffer,
  sha256,
  type CanonicalOffer,
} from '@desk/domain';
import {
  ALLOWLIST_CAPABILITIES,
  AllowlistKind,
  BPF_LOADER_UPGRADEABLE_PROGRAM_ID,
  CLASSIC_TOKEN_PROGRAM_ID,
  METAPLEX_TOKEN_METADATA_PROGRAM_ID,
  deriveAllowlistEntryPda,
  deriveAssociatedTokenAddress,
  deriveCancelReceiptPda,
  deriveFillReceiptPda,
  deriveMakerStatePda,
  deriveMetadataPda,
  deriveProtocolConfigPda,
  deriveSettlementAuthorityPda,
  type AllowlistSelection,
} from '@desk/solana-client';
import { PublicKey } from '@solana/web3.js';
import { z } from 'zod';

import type { ProtocolConfigResponse } from '../../lib/api';
import { P0_EVIDENCED_MAX_GIVE_NFTS } from './offer-draft';

const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';
const TOKEN_PROGRAM_ID = CLASSIC_TOKEN_PROGRAM_ID.toBase58();
const METADATA_PROGRAM_ID = METAPLEX_TOKEN_METADATA_PROGRAM_ID.toBase58();
const METADATA_V1_KEY = 4;
const NON_FUNGIBLE_TOKEN_STANDARD = 0;
const NON_FUNGIBLE_EDITION_TOKEN_STANDARD = 3;

const RawAccountSchema = z
  .object({
    executable: z.boolean(),
    owner: z.string(),
    data: z.tuple([z.string().max(32_768), z.literal('base64')]),
  })
  .passthrough();
type RawAccount = z.infer<typeof RawAccountSchema>;

const RawAccountsResultSchema = z
  .object({
    context: z.object({ slot: z.number().int().nonnegative().safe() }).passthrough(),
    value: z.array(RawAccountSchema.nullable()),
  })
  .passthrough();

const OwnedTokenAccountsResultSchema = z
  .object({
    context: z.object({ slot: z.number().int().nonnegative().safe() }).passthrough(),
    value: z.array(
      z
        .object({
          pubkey: z.string(),
          account: z
            .object({
              executable: z.literal(false),
              owner: z.string(),
              data: z
                .object({
                  program: z.literal('spl-token'),
                  parsed: z
                    .object({
                      type: z.literal('account'),
                      info: z
                        .object({
                          mint: z.string(),
                          owner: z.string(),
                          state: z.string(),
                          tokenAmount: z
                            .object({
                              amount: z.string().regex(/^(?:0|[1-9][0-9]*)$/),
                              decimals: z.number().int().nonnegative(),
                            })
                            .passthrough(),
                        })
                        .passthrough(),
                    })
                    .passthrough(),
                })
                .passthrough(),
            })
            .passthrough(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

const RpcEnvelopeSchema = z
  .object({
    jsonrpc: z.literal('2.0'),
    result: z.unknown().optional(),
    error: z.object({ code: z.number(), message: z.string() }).passthrough().optional(),
  })
  .passthrough();

export type FinalizedPreflightErrorCode =
  | 'RPC_ERROR'
  | 'WRONG_RPC_CLUSTER'
  | 'PROTOCOL_CONFIG_MISMATCH'
  | 'PROTOCOL_PAUSED'
  | 'MAKER_STATE_INVALID'
  | 'SOURCE_ACCOUNT_MISSING'
  | 'SOURCE_ACCOUNT_INVALID'
  | 'SOURCE_DELEGATE_MISSING'
  | 'INSUFFICIENT_BALANCE'
  | 'INVALID_NFT_METADATA'
  | 'UNSUPPORTED_TOKEN_STANDARD'
  | 'ASSET_NOT_ALLOWLISTED'
  | 'OFFER_UNAVAILABLE'
  | 'OFFER_EXPIRED';

export class FinalizedPreflightError extends Error {
  public constructor(
    public readonly code: FinalizedPreflightErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'FinalizedPreflightError';
  }
}

type RpcInput = Readonly<{
  rpcUrl: string;
  signal?: AbortSignal;
  fetch?: typeof globalThis.fetch;
}>;

async function rpc<Output>(
  input: RpcInput,
  method: string,
  params: readonly unknown[],
  schema: z.ZodType<Output>,
): Promise<Output> {
  let url: URL;
  try {
    url = new URL(input.rpcUrl);
  } catch {
    throw new FinalizedPreflightError('RPC_ERROR', 'Solana RPC URL is invalid.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new FinalizedPreflightError('RPC_ERROR', 'Solana RPC must use HTTP(S).');
  }
  let response: Response;
  try {
    response = await (input.fetch ?? globalThis.fetch)(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: crypto.randomUUID(), method, params }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
  } catch {
    throw new FinalizedPreflightError('RPC_ERROR', `Solana RPC ${method} request failed.`);
  }
  if (!response.ok) {
    throw new FinalizedPreflightError('RPC_ERROR', `Solana RPC returned HTTP ${response.status}.`);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new FinalizedPreflightError('RPC_ERROR', 'Solana RPC response is not valid JSON.');
  }
  const envelope = RpcEnvelopeSchema.safeParse(body);
  if (!envelope.success || envelope.data.error || envelope.data.result === undefined) {
    throw new FinalizedPreflightError('RPC_ERROR', 'Solana RPC returned an invalid response.');
  }
  const parsed = schema.safeParse(envelope.data.result);
  if (!parsed.success) {
    throw new FinalizedPreflightError('RPC_ERROR', `Solana RPC ${method} result is malformed.`);
  }
  return parsed.data;
}

class ByteReader {
  readonly #bytes: Uint8Array;
  #offset: number;

  public constructor(bytes: Uint8Array, offset = 0) {
    this.#bytes = bytes;
    this.#offset = offset;
  }

  public get remaining(): number {
    return this.#bytes.length - this.#offset;
  }

  public bytes(length: number, label: string): Uint8Array {
    if (!Number.isSafeInteger(length) || length < 0 || length > this.remaining) {
      throw new FinalizedPreflightError('SOURCE_ACCOUNT_INVALID', `Truncated data at ${label}.`);
    }
    const value = this.#bytes.slice(this.#offset, this.#offset + length);
    this.#offset += length;
    return value;
  }

  public u8(label: string): number {
    return this.bytes(1, label)[0]!;
  }

  public u16(label: string): number {
    const value = this.bytes(2, label);
    return value[0]! | (value[1]! << 8);
  }

  public u32(label: string): number {
    const value = this.bytes(4, label);
    return (value[0]! | (value[1]! << 8) | (value[2]! << 16) | (value[3]! << 24)) >>> 0;
  }

  public u64(label: string): bigint {
    const value = this.bytes(8, label);
    let result = 0n;
    for (let index = 7; index >= 0; index -= 1) result = (result << 8n) | BigInt(value[index]!);
    return result;
  }

  public bool(label: string): boolean {
    const value = this.u8(label);
    if (value !== 0 && value !== 1) {
      throw new FinalizedPreflightError('INVALID_NFT_METADATA', `${label} is not boolean.`);
    }
    return value === 1;
  }

  public pubkey(label: string): string {
    return encodeBase58(this.bytes(32, label));
  }

  public option<T>(label: string, read: () => T): T | null {
    const tag = this.u8(`${label}.option`);
    if (tag === 0) return null;
    if (tag !== 1) {
      throw new FinalizedPreflightError('INVALID_NFT_METADATA', `${label} option is malformed.`);
    }
    return read();
  }

  public skipString(label: string, maximum: number): void {
    const length = this.u32(`${label}.length`);
    if (length > maximum) {
      throw new FinalizedPreflightError('INVALID_NFT_METADATA', `${label} exceeds its limit.`);
    }
    const bytes = this.bytes(length, label);
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new FinalizedPreflightError('INVALID_NFT_METADATA', `${label} is not UTF-8.`);
    }
  }
}

function rawBytes(account: RawAccount, label: string): Uint8Array {
  try {
    return base64ToBytes(account.data[0]);
  } catch {
    throw new FinalizedPreflightError('SOURCE_ACCOUNT_INVALID', `${label} is not valid base64.`);
  }
}

async function accountDiscriminator(name: string): Promise<Uint8Array> {
  return (await sha256(new TextEncoder().encode(`account:${name}`))).slice(0, 8);
}

function anchorReader(
  account: RawAccount,
  programId: string,
  name: string,
  discriminator: Uint8Array,
  expectedLength: number,
): ByteReader {
  const bytes = rawBytes(account, name);
  if (
    account.executable ||
    account.owner !== programId ||
    bytes.length !== expectedLength ||
    !bytesEqual(bytes.slice(0, 8), discriminator)
  ) {
    throw new FinalizedPreflightError(
      'PROTOCOL_CONFIG_MISMATCH',
      `${name} is not an exact Desk program account.`,
    );
  }
  return new ByteReader(bytes, 8);
}

type Metadata = Readonly<{
  mint: string;
  collectionMint: string | null;
  collectionVerified: boolean;
}>;

function parseMetadata(account: RawAccount, mint: string): Metadata {
  if (account.executable || account.owner !== METADATA_PROGRAM_ID) {
    throw new FinalizedPreflightError(
      'INVALID_NFT_METADATA',
      `Metadata for ${mint} is not owned by Metaplex.`,
    );
  }
  const bytes = rawBytes(account, `metadata ${mint}`);
  if (bytes.length > 16 * 1024) {
    throw new FinalizedPreflightError('INVALID_NFT_METADATA', `Metadata for ${mint} is too large.`);
  }
  const reader = new ByteReader(bytes);
  if (reader.u8('metadata.key') !== METADATA_V1_KEY) {
    throw new FinalizedPreflightError('INVALID_NFT_METADATA', `${mint} is not MetadataV1.`);
  }
  reader.pubkey('metadata.updateAuthority');
  if (reader.pubkey('metadata.mint') !== mint) {
    throw new FinalizedPreflightError(
      'INVALID_NFT_METADATA',
      `Metadata mint differs from ${mint}.`,
    );
  }
  reader.skipString('metadata.name', 256);
  reader.skipString('metadata.symbol', 128);
  reader.skipString('metadata.uri', 2_048);
  reader.u16('metadata.sellerFeeBasisPoints');
  reader.option('metadata.creators', () => {
    const count = reader.u32('metadata.creators.length');
    if (count > 5) {
      throw new FinalizedPreflightError('INVALID_NFT_METADATA', 'Metadata has too many creators.');
    }
    for (let index = 0; index < count; index += 1) {
      reader.pubkey(`metadata.creators[${index}].address`);
      reader.bool(`metadata.creators[${index}].verified`);
      reader.u8(`metadata.creators[${index}].share`);
    }
    return true;
  });
  reader.bool('metadata.primarySaleHappened');
  reader.bool('metadata.isMutable');
  if (reader.remaining === 0) return { mint, collectionMint: null, collectionVerified: false };
  reader.option('metadata.editionNonce', () => reader.u8('metadata.editionNonce.value'));
  const tokenStandard =
    reader.remaining === 0
      ? null
      : reader.option('metadata.tokenStandard', () => reader.u8('metadata.tokenStandard.value'));
  if (
    tokenStandard !== null &&
    tokenStandard !== NON_FUNGIBLE_TOKEN_STANDARD &&
    tokenStandard !== NON_FUNGIBLE_EDITION_TOKEN_STANDARD
  ) {
    throw new FinalizedPreflightError(
      'UNSUPPORTED_TOKEN_STANDARD',
      `Metadata for ${mint} is programmable or fungible.`,
    );
  }
  const collection =
    reader.remaining === 0
      ? null
      : reader.option('metadata.collection', () => ({
          verified: reader.bool('metadata.collection.verified'),
          key: reader.pubkey('metadata.collection.key'),
        }));
  return {
    mint,
    collectionMint: collection?.key ?? null,
    collectionVerified: collection?.verified ?? false,
  };
}

function littleEndianU32(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

function littleEndianU64(bytes: Uint8Array, offset: number): bigint {
  let value = 0n;
  for (let index = 7; index >= 0; index -= 1)
    value = (value << 8n) | BigInt(bytes[offset + index]!);
  return value;
}

function parseClassicMint(
  account: RawAccount,
  address: string,
): { supply: bigint; decimals: number } {
  const bytes = rawBytes(account, `mint ${address}`);
  if (
    account.executable ||
    account.owner !== TOKEN_PROGRAM_ID ||
    bytes.length !== 82 ||
    bytes[45] !== 1
  ) {
    throw new FinalizedPreflightError(
      'UNSUPPORTED_TOKEN_STANDARD',
      `${address} is not an initialized classic SPL mint.`,
    );
  }
  return { supply: littleEndianU64(bytes, 36), decimals: bytes[44]! };
}

type ParsedTokenAccount = Readonly<{
  mint: string;
  owner: string;
  amount: bigint;
  delegate: string | null;
  delegatedAmount: bigint;
}>;

function parseClassicTokenAccount(account: RawAccount, address: string): ParsedTokenAccount {
  const bytes = rawBytes(account, `token account ${address}`);
  if (
    account.executable ||
    account.owner !== TOKEN_PROGRAM_ID ||
    bytes.length !== 165 ||
    bytes[108] !== 1
  ) {
    throw new FinalizedPreflightError(
      'SOURCE_ACCOUNT_INVALID',
      `${address} is not an initialized classic SPL token account.`,
    );
  }
  const delegateOption = littleEndianU32(bytes, 72);
  if (delegateOption !== 0 && delegateOption !== 1) {
    throw new FinalizedPreflightError(
      'SOURCE_ACCOUNT_INVALID',
      `${address} delegate is malformed.`,
    );
  }
  return {
    mint: encodeBase58(bytes.slice(0, 32)),
    owner: encodeBase58(bytes.slice(32, 64)),
    amount: littleEndianU64(bytes, 64),
    delegate: delegateOption === 1 ? encodeBase58(bytes.slice(76, 108)) : null,
    delegatedAmount: littleEndianU64(bytes, 121),
  };
}

type SourceCheck = Readonly<{
  mint: string;
  address: string;
  owner: string;
  amount: bigint;
  exactAmount: boolean;
  delegate?: string;
  delegatedAmount?: bigint;
}>;

type DestinationCheck = Readonly<{
  mint: string;
  address: string;
  owner: string;
}>;

function assertTokenSource(account: RawAccount, check: SourceCheck): ParsedTokenAccount {
  const parsed = parseClassicTokenAccount(account, check.address);
  if (parsed.mint !== check.mint || parsed.owner !== check.owner) {
    throw new FinalizedPreflightError(
      'SOURCE_ACCOUNT_INVALID',
      `Source ${check.address} has a different mint or owner.`,
    );
  }
  if (
    (check.exactAmount && parsed.amount !== check.amount) ||
    (!check.exactAmount && parsed.amount < check.amount)
  ) {
    throw new FinalizedPreflightError(
      'INSUFFICIENT_BALANCE',
      `Source ${check.address} no longer has the reviewed amount.`,
    );
  }
  if (
    check.delegate !== undefined &&
    (parsed.delegate !== check.delegate || parsed.delegatedAmount < (check.delegatedAmount ?? 0n))
  ) {
    throw new FinalizedPreflightError(
      'SOURCE_DELEGATE_MISSING',
      `Source ${check.address} is not delegated for the reviewed amount.`,
    );
  }
  return parsed;
}

function assertTokenDestination(account: RawAccount | null, check: DestinationCheck): void {
  if (account === null) return;
  if (account.owner === SYSTEM_PROGRAM_ID && rawBytes(account, check.address).length === 0) return;
  const parsed = parseClassicTokenAccount(account, check.address);
  if (parsed.mint !== check.mint || parsed.owner !== check.owner) {
    throw new FinalizedPreflightError(
      'SOURCE_ACCOUNT_INVALID',
      `Destination ${check.address} has a different mint or owner.`,
    );
  }
}

function assertProtocolConfig(
  account: RawAccount,
  config: ProtocolConfigResponse,
  expectedBump: number,
  discriminator: Uint8Array,
  options: Readonly<{ allowPaused?: boolean }> = {},
): void {
  const reader = anchorReader(account, config.programId, 'ProtocolConfig', discriminator, 175);
  reader.pubkey('config.admin');
  const paused = reader.u8('config.paused');
  const feeBps = reader.u16('config.feeBps');
  const usdcMint = reader.pubkey('config.usdcMint');
  const genesis = encodeBase58(reader.bytes(32, 'config.genesis'));
  const programs = [reader.pubkey('config.program0'), reader.pubkey('config.program1')];
  const programCount = reader.u8('config.programCount');
  const maxGiveNfts = reader.u16('config.maxGiveNfts');
  const bump = reader.u8('config.bump');
  if (paused === 1 && !options.allowPaused) {
    throw new FinalizedPreflightError('PROTOCOL_PAUSED', 'The settlement program is paused.');
  }
  if (
    (paused !== 0 && paused !== 1) ||
    feeBps !== 0 ||
    usdcMint !== config.usdcMint ||
    genesis !== config.clusterGenesisHash ||
    bump !== expectedBump ||
    maxGiveNfts !== config.maxGiveNfts ||
    programCount !== config.allowedTokenPrograms.length ||
    !programs.slice(0, programCount).includes(TOKEN_PROGRAM_ID) ||
    config.allowedTokenPrograms.some((program, index) => programs[index] !== program)
  ) {
    throw new FinalizedPreflightError(
      'PROTOCOL_CONFIG_MISMATCH',
      'Finalized ProtocolConfig differs from the reviewed API domain.',
    );
  }
}

function parseMakerState(
  account: RawAccount,
  programId: string,
  maker: string,
  expectedBump: number,
  discriminator: Uint8Array,
): bigint {
  const reader = anchorReader(account, programId, 'MakerState', discriminator, 49);
  if (reader.pubkey('makerState.maker') !== maker) {
    throw new FinalizedPreflightError('MAKER_STATE_INVALID', 'MakerState owner differs.');
  }
  const minNonce = reader.u64('makerState.minNonce');
  if (reader.u8('makerState.bump') !== expectedBump) {
    throw new FinalizedPreflightError('MAKER_STATE_INVALID', 'MakerState bump differs.');
  }
  return minNonce;
}

function parseAllowlist(
  account: RawAccount,
  input: {
    programId: string;
    kind: AllowlistKind;
    key: string;
    bump: number;
    discriminator: Uint8Array;
  },
): boolean {
  if (account.executable || account.owner !== input.programId) return false;
  try {
    const reader = anchorReader(
      account,
      input.programId,
      'AllowlistEntry',
      input.discriminator,
      77,
    );
    const kind = reader.u8('allowlist.kind');
    const key = reader.pubkey('allowlist.key');
    const active = reader.u8('allowlist.active');
    const capabilities = reader.u16('allowlist.capabilities');
    reader.pubkey('allowlist.addedBy');
    const bump = reader.u8('allowlist.bump');
    return (
      kind === input.kind &&
      key === input.key &&
      active === 1 &&
      (capabilities & ALLOWLIST_CAPABILITIES.classicSplSettlement) !== 0 &&
      bump === input.bump
    );
  } catch {
    return false;
  }
}

type AccountDescriptor = Readonly<{ key: string; address: string }>;

function indexedAccounts(
  descriptors: readonly AccountDescriptor[],
  accounts: readonly (RawAccount | null)[],
): Map<string, RawAccount | null> {
  if (descriptors.length !== accounts.length) {
    throw new FinalizedPreflightError('RPC_ERROR', 'RPC account count differs from the request.');
  }
  return new Map(descriptors.map((descriptor, index) => [descriptor.key, accounts[index] ?? null]));
}

function requireAccount(accounts: ReadonlyMap<string, RawAccount | null>, key: string): RawAccount {
  const account = accounts.get(key);
  if (!account) {
    throw new FinalizedPreflightError('SOURCE_ACCOUNT_MISSING', `${key} is missing onchain.`);
  }
  return account;
}

async function assertGenesis(input: RpcInput, expected: string): Promise<void> {
  const genesis = await rpc(input, 'getGenesisHash', [], z.string());
  if (genesis !== expected) {
    throw new FinalizedPreflightError(
      'WRONG_RPC_CLUSTER',
      'RPC genesis hash differs from the reviewed cluster.',
    );
  }
}

async function discoverNftSources(
  input: RpcInput & { owner: string; mints: readonly string[]; minContextSlot?: number },
): Promise<{ slot: number; sources: ReadonlyMap<string, string> }> {
  const result = await rpc(
    input,
    'getTokenAccountsByOwner',
    [
      input.owner,
      { programId: TOKEN_PROGRAM_ID },
      {
        encoding: 'jsonParsed',
        commitment: 'finalized',
        ...(input.minContextSlot === undefined ? {} : { minContextSlot: input.minContextSlot }),
      },
    ],
    OwnedTokenAccountsResultSchema,
  );
  if (input.minContextSlot !== undefined && result.context.slot < input.minContextSlot) {
    throw new FinalizedPreflightError(
      'RPC_ERROR',
      'Finalized NFT source response predates the required context slot.',
    );
  }
  const sources = new Map<string, string>();
  for (const mint of input.mints) {
    const matches = result.value.filter(({ account }) => {
      const info = account.data.parsed.info;
      return (
        account.owner === TOKEN_PROGRAM_ID &&
        info.mint === mint &&
        info.owner === input.owner &&
        info.state === 'initialized' &&
        info.tokenAmount.amount === '1' &&
        info.tokenAmount.decimals === 0
      );
    });
    if (matches.length !== 1) {
      throw new FinalizedPreflightError(
        'SOURCE_ACCOUNT_MISSING',
        `Expected exactly one finalized NFT source for ${mint}; found ${matches.length}.`,
      );
    }
    try {
      sources.set(mint, new PublicKey(matches[0]!.pubkey).toBase58());
    } catch {
      throw new FinalizedPreflightError(
        'SOURCE_ACCOUNT_INVALID',
        `RPC returned an invalid source address for ${mint}.`,
      );
    }
  }
  return { slot: result.context.slot, sources };
}

async function preliminaryMetadata(
  input: RpcInput & { mints: readonly string[]; minContextSlot: number },
): Promise<{ slot: number; metadata: readonly Metadata[] }> {
  const result = await rpc(
    input,
    'getMultipleAccounts',
    [
      input.mints.map((mint) => deriveMetadataPda(mint).address.toBase58()),
      { encoding: 'base64', commitment: 'finalized', minContextSlot: input.minContextSlot },
    ],
    RawAccountsResultSchema,
  );
  if (result.context.slot < input.minContextSlot) {
    throw new FinalizedPreflightError(
      'RPC_ERROR',
      'Finalized metadata response predates the required context slot.',
    );
  }
  if (result.value.some((account) => account === null)) {
    throw new FinalizedPreflightError(
      'INVALID_NFT_METADATA',
      'Every reviewed NFT needs finalized Metaplex metadata.',
    );
  }
  return {
    slot: result.context.slot,
    metadata: input.mints.map((mint, index) => parseMetadata(result.value[index]!, mint)),
  };
}

type CommonSnapshotInput = RpcInput &
  Readonly<{
    config: ProtocolConfigResponse;
    maker: string;
    mints: readonly string[];
    sourceChecks: readonly SourceCheck[];
    destinationChecks?: readonly DestinationCheck[];
    fungibleMints?: readonly string[];
    minContextSlot: number;
    includeMakerState: boolean;
    offer?: CanonicalOffer;
  }>;

type CommonSnapshot = Readonly<{
  slot: number;
  chainUnix: bigint;
  makerStateExists: boolean;
  minNonce: bigint;
  allowlists: ReadonlyMap<string, AllowlistSelection>;
  tokenAccounts: ReadonlyMap<string, ParsedTokenAccount>;
  mintDecimals: ReadonlyMap<string, number>;
}>;

async function loadCommonSnapshot(input: CommonSnapshotInput): Promise<CommonSnapshot> {
  const initial = await preliminaryMetadata({
    ...input,
    minContextSlot: input.minContextSlot,
  });
  const configPda = deriveProtocolConfigPda(input.config.programId);
  const makerPda = deriveMakerStatePda(input.config.programId, input.maker);
  const allowlistCandidates = initial.metadata.flatMap((metadata) => {
    const direct = deriveAllowlistEntryPda(
      input.config.programId,
      AllowlistKind.Mint,
      metadata.mint,
    );
    const candidates = [
      {
        mint: metadata.mint,
        kind: AllowlistKind.Mint,
        key: metadata.mint,
        address: direct.address.toBase58(),
        bump: direct.bump,
      },
    ];
    if (metadata.collectionVerified && metadata.collectionMint) {
      const collection = deriveAllowlistEntryPda(
        input.config.programId,
        AllowlistKind.VerifiedCollection,
        metadata.collectionMint,
      );
      candidates.push({
        mint: metadata.mint,
        kind: AllowlistKind.VerifiedCollection,
        key: metadata.collectionMint,
        address: collection.address.toBase58(),
        bump: collection.bump,
      });
    }
    return candidates;
  });
  const descriptors: AccountDescriptor[] = [
    { key: 'control:program', address: input.config.programId },
    { key: 'control:config', address: configPda.address.toBase58() },
    { key: 'control:maker', address: makerPda.address.toBase58() },
    ...input.mints.flatMap((mint) => [
      { key: `mint:${mint}`, address: mint },
      { key: `metadata:${mint}`, address: deriveMetadataPda(mint).address.toBase58() },
    ]),
    ...(input.fungibleMints ?? []).map((mint) => ({
      key: `fungible-mint:${mint}`,
      address: mint,
    })),
    ...input.sourceChecks.map((check) => ({
      key: `source:${check.address}`,
      address: check.address,
    })),
    ...(input.destinationChecks ?? []).map((check) => ({
      key: `destination:${check.address}`,
      address: check.address,
    })),
    ...allowlistCandidates.map((candidate) => ({
      key: `allowlist:${candidate.mint}:${candidate.kind}`,
      address: candidate.address,
    })),
  ];
  const offerHash = input.offer ? await hashCanonicalOffer(input.offer) : null;
  if (offerHash) {
    descriptors.push(
      {
        key: 'control:fill-receipt',
        address: deriveFillReceiptPda(input.config.programId, offerHash).address.toBase58(),
      },
      {
        key: 'control:cancel-receipt',
        address: deriveCancelReceiptPda(
          input.config.programId,
          input.maker,
          offerHash,
        ).address.toBase58(),
      },
    );
  }
  const result = await rpc(
    input,
    'getMultipleAccounts',
    [
      descriptors.map(({ address }) => address),
      {
        encoding: 'base64',
        commitment: 'finalized',
        minContextSlot: Math.max(input.minContextSlot, initial.slot),
      },
    ],
    RawAccountsResultSchema,
  );
  const requiredSnapshotSlot = Math.max(input.minContextSlot, initial.slot);
  if (result.context.slot < requiredSnapshotSlot) {
    throw new FinalizedPreflightError(
      'RPC_ERROR',
      'Finalized authorization snapshot predates its required context slot.',
    );
  }
  const accounts = indexedAccounts(descriptors, result.value);
  const [configDiscriminator, makerDiscriminator, allowlistDiscriminator] = await Promise.all([
    accountDiscriminator('ProtocolConfig'),
    accountDiscriminator('MakerState'),
    accountDiscriminator('AllowlistEntry'),
  ]);
  const programAccount = requireAccount(accounts, 'control:program');
  if (
    !programAccount.executable ||
    programAccount.owner !== BPF_LOADER_UPGRADEABLE_PROGRAM_ID.toBase58()
  ) {
    throw new FinalizedPreflightError(
      'PROTOCOL_CONFIG_MISMATCH',
      'Configured settlement program is missing, not executable, or has the wrong loader owner.',
    );
  }
  assertProtocolConfig(
    requireAccount(accounts, 'control:config'),
    input.config,
    configPda.bump,
    configDiscriminator,
  );
  const makerRaw = accounts.get('control:maker') ?? null;
  const makerAccount =
    makerRaw &&
    !(makerRaw.owner === SYSTEM_PROGRAM_ID && rawBytes(makerRaw, 'MakerState').length === 0)
      ? makerRaw
      : null;
  if (input.includeMakerState && !makerAccount) {
    throw new FinalizedPreflightError('MAKER_STATE_INVALID', 'MakerState is not initialized.');
  }
  const minNonce = makerAccount
    ? parseMakerState(
        makerAccount,
        input.config.programId,
        input.maker,
        makerPda.bump,
        makerDiscriminator,
      )
    : 0n;

  const finalMetadata = new Map<string, Metadata>();
  const mintDecimals = new Map<string, number>();
  for (const mint of input.mints) {
    const parsedMint = parseClassicMint(requireAccount(accounts, `mint:${mint}`), mint);
    if (parsedMint.supply !== 1n || parsedMint.decimals !== 0) {
      throw new FinalizedPreflightError(
        'UNSUPPORTED_TOKEN_STANDARD',
        `${mint} is not a supply=1, decimals=0 classic NFT.`,
      );
    }
    mintDecimals.set(mint, parsedMint.decimals);
    finalMetadata.set(mint, parseMetadata(requireAccount(accounts, `metadata:${mint}`), mint));
  }
  for (const mint of input.fungibleMints ?? []) {
    const parsedMint = parseClassicMint(requireAccount(accounts, `fungible-mint:${mint}`), mint);
    if (parsedMint.decimals === 0 && parsedMint.supply <= 1n) {
      throw new FinalizedPreflightError(
        'SOURCE_ACCOUNT_INVALID',
        `Configured token mint ${mint} is NFT-like.`,
      );
    }
    mintDecimals.set(mint, parsedMint.decimals);
  }

  const tokenAccounts = new Map<string, ParsedTokenAccount>();
  for (const check of input.sourceChecks) {
    tokenAccounts.set(
      check.address,
      assertTokenSource(requireAccount(accounts, `source:${check.address}`), check),
    );
  }
  for (const check of input.destinationChecks ?? []) {
    assertTokenDestination(accounts.get(`destination:${check.address}`) ?? null, check);
  }
  if (input.offer) {
    for (const key of ['control:fill-receipt', 'control:cancel-receipt']) {
      const receipt = accounts.get(key) ?? null;
      if (
        receipt &&
        !(receipt.owner === SYSTEM_PROGRAM_ID && rawBytes(receipt, key).length === 0)
      ) {
        throw new FinalizedPreflightError(
          'OFFER_UNAVAILABLE',
          key.includes('fill') ? 'Offer is already filled.' : 'Offer is cancelled.',
        );
      }
    }
  }
  const allowlists = new Map<string, AllowlistSelection>();
  for (const mint of input.mints) {
    const metadata = finalMetadata.get(mint)!;
    const candidates = allowlistCandidates.filter(
      ({ mint: candidateMint }) => candidateMint === mint,
    );
    const direct = candidates.find(({ kind }) => kind === AllowlistKind.Mint);
    const collection = candidates.find(
      (candidate) =>
        candidate.kind === AllowlistKind.VerifiedCollection &&
        metadata.collectionVerified &&
        metadata.collectionMint === candidate.key,
    );
    const selected = [direct, collection].find(
      (candidate) =>
        candidate !== undefined &&
        (() => {
          const account = accounts.get(`allowlist:${candidate.mint}:${candidate.kind}`);
          return (
            account !== null &&
            account !== undefined &&
            parseAllowlist(account, {
              programId: input.config.programId,
              kind: candidate.kind,
              key: candidate.key,
              bump: candidate.bump,
              discriminator: allowlistDiscriminator,
            })
          );
        })(),
    );
    if (!selected) {
      throw new FinalizedPreflightError(
        'ASSET_NOT_ALLOWLISTED',
        `${mint} has no active finalized classic-SPL allowlist entry.`,
      );
    }
    allowlists.set(mint, { kind: selected.kind, key: selected.key });
  }

  const blockTime = await rpc(
    input,
    'getBlockTime',
    [result.context.slot],
    z.number().int().safe().nullable(),
  );
  if (blockTime === null) {
    throw new FinalizedPreflightError('RPC_ERROR', 'Finalized Solana chain time is unavailable.');
  }
  return {
    // The complete account snapshot was authenticated at this exact slot.
    // Never overclaim a later getSlot value that was not used for the reads.
    slot: result.context.slot,
    chainUnix: BigInt(blockTime),
    makerStateExists: makerAccount !== null,
    minNonce,
    allowlists,
    tokenAccounts,
    mintDecimals,
  };
}

export type FinalizedComposerState = Readonly<{
  checkedSlot: number;
  chainUnix: bigint;
  makerStateExists: boolean;
  minNonce: bigint;
  targetAllowlist: AllowlistSelection;
  giveNfts: readonly {
    mint: string;
    source: string;
    allowlist: AllowlistSelection;
  }[];
  usdc?: {
    mint: string;
    source: string;
    decimals: number;
    amountBaseUnits: string;
  };
}>;

/** Reads the configured test-token precision from finalized chain state. */
export async function loadFinalizedConfiguredUsdcDecimals(
  input: RpcInput & Readonly<{ config: ProtocolConfigResponse }>,
): Promise<{ decimals: number; checkedSlot: number }> {
  await assertGenesis(input, input.config.clusterGenesisHash);
  const result = await rpc(
    input,
    'getMultipleAccounts',
    [[input.config.usdcMint], { encoding: 'base64', commitment: 'finalized' }],
    RawAccountsResultSchema,
  );
  const account = result.value[0];
  if (!account) {
    throw new FinalizedPreflightError('SOURCE_ACCOUNT_MISSING', 'Configured USDC mint is missing.');
  }
  const mint = parseClassicMint(account, input.config.usdcMint);
  if (mint.decimals === 0 && mint.supply <= 1n) {
    throw new FinalizedPreflightError(
      'SOURCE_ACCOUNT_INVALID',
      'Configured USDC mint is NFT-like.',
    );
  }
  return { decimals: mint.decimals, checkedSlot: result.context.slot };
}

/**
 * Resolves public API asset candidates into finalized, exact composer inputs.
 * No owner/source/allowlist field from the API projection is authoritative.
 */
export async function loadFinalizedComposerState(
  input: RpcInput &
    Readonly<{
      config: ProtocolConfigResponse;
      maker: string;
      targetMint: string;
      giveMints: readonly string[];
      usdcAmountBaseUnits?: string;
      minContextSlot?: number;
    }>,
): Promise<FinalizedComposerState> {
  if (input.giveMints.length === 0) {
    throw new FinalizedPreflightError(
      'SOURCE_ACCOUNT_MISSING',
      'Desk MVP requires at least one maker NFT.',
    );
  }
  const mints = [input.targetMint, ...input.giveMints];
  if (new Set(mints).size !== mints.length) {
    throw new FinalizedPreflightError('SOURCE_ACCOUNT_INVALID', 'NFT mints must be unique.');
  }
  if (input.giveMints.length > Math.min(input.config.maxGiveNfts, P0_EVIDENCED_MAX_GIVE_NFTS)) {
    throw new FinalizedPreflightError(
      'SOURCE_ACCOUNT_INVALID',
      'The selected basket exceeds finalized protocol limits.',
    );
  }
  if (
    input.usdcAmountBaseUnits !== undefined &&
    (!/^(?:[1-9][0-9]{0,19})$/.test(input.usdcAmountBaseUnits) ||
      BigInt(input.usdcAmountBaseUnits) > 0xffff_ffff_ffff_ffffn)
  ) {
    throw new FinalizedPreflightError(
      'SOURCE_ACCOUNT_INVALID',
      'USDC amount must be a canonical positive u64 base-unit string.',
    );
  }
  await assertGenesis(input, input.config.clusterGenesisHash);
  const discovered = await discoverNftSources({
    ...input,
    owner: input.maker,
    mints: input.giveMints,
    ...(input.minContextSlot === undefined ? {} : { minContextSlot: input.minContextSlot }),
  });
  const sourceChecks: SourceCheck[] = input.giveMints.map((mint) => ({
    mint,
    address: discovered.sources.get(mint)!,
    owner: input.maker,
    amount: 1n,
    exactAmount: true,
  }));
  let usdc: { mint: string; source: string; decimals: number; amountBaseUnits: string } | undefined;
  if (input.usdcAmountBaseUnits !== undefined) {
    const amount = BigInt(input.usdcAmountBaseUnits);
    const source = deriveAssociatedTokenAddress({
      owner: input.maker,
      mint: input.config.usdcMint,
    }).toBase58();
    sourceChecks.push({
      mint: input.config.usdcMint,
      address: source,
      owner: input.maker,
      amount,
      exactAmount: false,
    });
    usdc = {
      mint: input.config.usdcMint,
      source,
      decimals: -1,
      amountBaseUnits: amount.toString(),
    };
  }
  const snapshot = await loadCommonSnapshot({
    ...input,
    maker: input.maker,
    mints,
    sourceChecks,
    ...(usdc === undefined ? {} : { fungibleMints: [usdc.mint] }),
    minContextSlot: Math.max(discovered.slot, input.minContextSlot ?? 0),
    includeMakerState: false,
  });
  if (usdc) usdc = { ...usdc, decimals: snapshot.mintDecimals.get(usdc.mint)! };
  return {
    checkedSlot: snapshot.slot,
    chainUnix: snapshot.chainUnix,
    makerStateExists: snapshot.makerStateExists,
    minNonce: snapshot.minNonce,
    targetAllowlist: snapshot.allowlists.get(input.targetMint)!,
    giveNfts: input.giveMints.map((mint) => ({
      mint,
      source: discovered.sources.get(mint)!,
      allowlist: snapshot.allowlists.get(mint)!,
    })),
    ...(usdc === undefined ? {} : { usdc }),
  };
}

export type FinalizedAcceptState = Readonly<{
  checkedSlot: number;
  chainUnix: bigint;
  targetSource: string;
  targetAllowlist: AllowlistSelection;
  giveNfts: readonly {
    mint: string;
    source: string;
    allowlist: AllowlistSelection;
  }[];
  usdc?: { mint: string; source: string; decimals: number; amountBaseUnits: string };
}>;

export type FinalizedMakerOfferReadiness = Readonly<{
  checkedSlot: number;
  chainUnix: bigint;
  targetAllowlist: AllowlistSelection;
  giveNfts: readonly {
    mint: string;
    source: string;
    allowlist: AllowlistSelection;
  }[];
  usdc?: { mint: string; source: string; decimals: number; amountBaseUnits: string };
}>;

/**
 * Revalidates a maker's finalized post-approval state immediately before an
 * offer-signature prompt. Unlike accept preflight, this intentionally does not
 * discover or require any future taker's target-NFT source.
 */
export async function loadFinalizedMakerOfferReadiness(
  input: RpcInput &
    Readonly<{
      config: ProtocolConfigResponse;
      offer: CanonicalOffer;
      makerSources: {
        giveNfts: readonly { mint: string; tokenAccount: string }[];
        usdcTokenAccount?: string;
      };
      minContextSlot?: number;
    }>,
): Promise<FinalizedMakerOfferReadiness> {
  if (
    input.offer.programId !== input.config.programId ||
    input.offer.clusterGenesisHash !== input.config.clusterGenesisHash
  ) {
    throw new FinalizedPreflightError(
      'PROTOCOL_CONFIG_MISMATCH',
      'Offer program or cluster domain differs from finalized configuration.',
    );
  }
  const targetMint = input.offer.get[0].mint;
  const giveLegs = input.offer.give.filter((leg) => leg.type === 'nft');
  if (
    input.offer.get[0].tokenProgram !== TOKEN_PROGRAM_ID ||
    giveLegs.some((leg) => leg.tokenProgram !== TOKEN_PROGRAM_ID)
  ) {
    throw new FinalizedPreflightError(
      'UNSUPPORTED_TOKEN_STANDARD',
      'Desk MVP settlement accepts only classic SPL Token NFTs.',
    );
  }
  if (giveLegs.length > Math.min(input.config.maxGiveNfts, P0_EVIDENCED_MAX_GIVE_NFTS)) {
    throw new FinalizedPreflightError(
      'PROTOCOL_CONFIG_MISMATCH',
      'Offer basket exceeds finalized protocol limits.',
    );
  }
  const usdcLeg = input.offer.give.find((leg) => leg.type === 'spl_token');
  if (usdcLeg && usdcLeg.mint !== input.config.usdcMint) {
    throw new FinalizedPreflightError(
      'PROTOCOL_CONFIG_MISMATCH',
      'Offer token leg is not the finalized configured USDC mint.',
    );
  }
  const sourceByMint = new Map(
    input.makerSources.giveNfts.map(({ mint, tokenAccount }) => [mint, tokenAccount] as const),
  );
  if (sourceByMint.size !== input.makerSources.giveNfts.length) {
    throw new FinalizedPreflightError(
      'SOURCE_ACCOUNT_INVALID',
      'Maker source mints are duplicated.',
    );
  }
  const settlementAuthority = deriveSettlementAuthorityPda(
    input.config.programId,
  ).address.toBase58();
  const sourceChecks: SourceCheck[] = giveLegs.map((leg) => {
    const source = sourceByMint.get(leg.mint);
    if (!source) {
      throw new FinalizedPreflightError(
        'SOURCE_ACCOUNT_MISSING',
        `Maker source for ${leg.mint} is missing.`,
      );
    }
    return {
      mint: leg.mint,
      address: source,
      owner: input.offer.maker,
      amount: 1n,
      exactAmount: true,
      delegate: settlementAuthority,
      delegatedAmount: 1n,
    };
  });
  let usdcSource: string | undefined;
  if (usdcLeg) {
    usdcSource = input.makerSources.usdcTokenAccount;
    if (!usdcSource) {
      throw new FinalizedPreflightError('SOURCE_ACCOUNT_MISSING', 'Maker USDC source is missing.');
    }
    sourceChecks.push({
      mint: usdcLeg.mint,
      address: usdcSource,
      owner: input.offer.maker,
      amount: BigInt(usdcLeg.amountBaseUnits),
      exactAmount: false,
      delegate: settlementAuthority,
      delegatedAmount: BigInt(usdcLeg.amountBaseUnits),
    });
  }
  await assertGenesis(input, input.config.clusterGenesisHash);
  const snapshot = await loadCommonSnapshot({
    ...input,
    maker: input.offer.maker,
    mints: [targetMint, ...giveLegs.map(({ mint }) => mint)],
    sourceChecks,
    ...(usdcLeg === undefined ? {} : { fungibleMints: [usdcLeg.mint] }),
    minContextSlot: input.minContextSlot ?? 0,
    includeMakerState: true,
    offer: input.offer,
  });
  if (snapshot.minNonce > BigInt(input.offer.nonce)) {
    throw new FinalizedPreflightError('OFFER_UNAVAILABLE', 'Maker nonce invalidated this offer.');
  }
  if (snapshot.chainUnix >= BigInt(input.offer.expiryUnix)) {
    throw new FinalizedPreflightError(
      'OFFER_EXPIRED',
      'Offer expired according to finalized chain time.',
    );
  }
  let usdc: FinalizedMakerOfferReadiness['usdc'];
  if (usdcLeg) {
    usdc = {
      mint: usdcLeg.mint,
      source: usdcSource!,
      decimals: snapshot.mintDecimals.get(usdcLeg.mint)!,
      amountBaseUnits: usdcLeg.amountBaseUnits,
    };
  }
  return {
    checkedSlot: snapshot.slot,
    chainUnix: snapshot.chainUnix,
    targetAllowlist: snapshot.allowlists.get(targetMint)!,
    giveNfts: giveLegs.map((leg) => ({
      mint: leg.mint,
      source: sourceByMint.get(leg.mint)!,
      allowlist: snapshot.allowlists.get(leg.mint)!,
    })),
    ...(usdc === undefined ? {} : { usdc }),
  };
}

export async function loadFinalizedCancelState(
  input: RpcInput &
    Readonly<{
      config: ProtocolConfigResponse;
      offer: CanonicalOffer;
      maker: string;
      minContextSlot?: number;
    }>,
): Promise<{ checkedSlot: number }> {
  if (
    input.offer.programId !== input.config.programId ||
    input.offer.clusterGenesisHash !== input.config.clusterGenesisHash ||
    input.offer.maker !== input.maker
  ) {
    throw new FinalizedPreflightError(
      'PROTOCOL_CONFIG_MISMATCH',
      'Cancellation maker, program, or cluster differs from the signed offer.',
    );
  }
  await assertGenesis(input, input.config.clusterGenesisHash);
  const offerHash = await hashCanonicalOffer(input.offer);
  const configPda = deriveProtocolConfigPda(input.config.programId);
  const descriptors: AccountDescriptor[] = [
    { key: 'program', address: input.config.programId },
    { key: 'config', address: configPda.address.toBase58() },
    {
      key: 'fill',
      address: deriveFillReceiptPda(input.config.programId, offerHash).address.toBase58(),
    },
    {
      key: 'cancel',
      address: deriveCancelReceiptPda(
        input.config.programId,
        input.maker,
        offerHash,
      ).address.toBase58(),
    },
  ];
  const result = await rpc(
    input,
    'getMultipleAccounts',
    [
      descriptors.map(({ address }) => address),
      {
        encoding: 'base64',
        commitment: 'finalized',
        ...(input.minContextSlot === undefined ? {} : { minContextSlot: input.minContextSlot }),
      },
    ],
    RawAccountsResultSchema,
  );
  if (input.minContextSlot !== undefined && result.context.slot < input.minContextSlot) {
    throw new FinalizedPreflightError(
      'RPC_ERROR',
      'Finalized cancel snapshot predates its required context slot.',
    );
  }
  const accounts = indexedAccounts(descriptors, result.value);
  const programAccount = requireAccount(accounts, 'program');
  if (
    !programAccount.executable ||
    programAccount.owner !== BPF_LOADER_UPGRADEABLE_PROGRAM_ID.toBase58()
  ) {
    throw new FinalizedPreflightError(
      'PROTOCOL_CONFIG_MISMATCH',
      'Configured settlement program is not executable or has the wrong loader owner.',
    );
  }
  assertProtocolConfig(
    requireAccount(accounts, 'config'),
    input.config,
    configPda.bump,
    await accountDiscriminator('ProtocolConfig'),
    { allowPaused: true },
  );
  for (const key of ['fill', 'cancel']) {
    const receipt = accounts.get(key) ?? null;
    if (receipt && !(receipt.owner === SYSTEM_PROGRAM_ID && rawBytes(receipt, key).length === 0)) {
      throw new FinalizedPreflightError(
        'OFFER_UNAVAILABLE',
        key === 'fill' ? 'Offer is already filled.' : 'Offer is already cancelled.',
      );
    }
  }
  return { checkedSlot: result.context.slot };
}

/** Fresh finalized source/delegate/balance/allowlist state for an exact accept review. */
export async function loadFinalizedAcceptState(
  input: RpcInput &
    Readonly<{
      config: ProtocolConfigResponse;
      offer: CanonicalOffer;
      acceptor: string;
      makerSources: {
        giveNfts: readonly { mint: string; tokenAccount: string }[];
        usdcTokenAccount?: string;
      };
      minContextSlot?: number;
    }>,
): Promise<FinalizedAcceptState> {
  if (
    input.offer.programId !== input.config.programId ||
    input.offer.clusterGenesisHash !== input.config.clusterGenesisHash
  ) {
    throw new FinalizedPreflightError(
      'PROTOCOL_CONFIG_MISMATCH',
      'Offer program or cluster domain differs from finalized configuration.',
    );
  }
  if (input.offer.taker !== null && input.offer.taker !== input.acceptor) {
    throw new FinalizedPreflightError('SOURCE_ACCOUNT_INVALID', 'Offer names a different taker.');
  }
  await assertGenesis(input, input.config.clusterGenesisHash);
  const targetMint = input.offer.get[0].mint;
  const giveLegs = input.offer.give.filter((leg) => leg.type === 'nft');
  if (
    input.offer.get[0].tokenProgram !== TOKEN_PROGRAM_ID ||
    giveLegs.some((leg) => leg.tokenProgram !== TOKEN_PROGRAM_ID)
  ) {
    throw new FinalizedPreflightError(
      'UNSUPPORTED_TOKEN_STANDARD',
      'Desk MVP settlement accepts only classic SPL Token NFTs.',
    );
  }
  if (giveLegs.length > Math.min(input.config.maxGiveNfts, P0_EVIDENCED_MAX_GIVE_NFTS)) {
    throw new FinalizedPreflightError(
      'PROTOCOL_CONFIG_MISMATCH',
      'Offer basket exceeds finalized protocol limits.',
    );
  }
  const configuredUsdcLeg = input.offer.give.find((leg) => leg.type === 'spl_token');
  if (configuredUsdcLeg && configuredUsdcLeg.mint !== input.config.usdcMint) {
    throw new FinalizedPreflightError(
      'PROTOCOL_CONFIG_MISMATCH',
      'Offer token leg is not the finalized configured USDC mint.',
    );
  }
  const sourceByMint = new Map(
    input.makerSources.giveNfts.map(({ mint, tokenAccount }) => [mint, tokenAccount] as const),
  );
  if (sourceByMint.size !== input.makerSources.giveNfts.length) {
    throw new FinalizedPreflightError(
      'SOURCE_ACCOUNT_INVALID',
      'Maker source mints are duplicated.',
    );
  }
  const target = await discoverNftSources({
    ...input,
    owner: input.acceptor,
    mints: [targetMint],
    ...(input.minContextSlot === undefined ? {} : { minContextSlot: input.minContextSlot }),
  });
  const settlementAuthority = deriveSettlementAuthorityPda(
    input.config.programId,
  ).address.toBase58();
  const sourceChecks: SourceCheck[] = [
    {
      mint: targetMint,
      address: target.sources.get(targetMint)!,
      owner: input.acceptor,
      amount: 1n,
      exactAmount: true,
    },
    ...giveLegs.map((leg) => {
      const address = sourceByMint.get(leg.mint);
      if (!address) {
        throw new FinalizedPreflightError(
          'SOURCE_ACCOUNT_MISSING',
          `Maker source for ${leg.mint} is missing.`,
        );
      }
      return {
        mint: leg.mint,
        address,
        owner: input.offer.maker,
        amount: 1n,
        exactAmount: true,
        delegate: settlementAuthority,
        delegatedAmount: 1n,
      };
    }),
  ];
  const usdcLeg = input.offer.give.find((leg) => leg.type === 'spl_token');
  let usdcSource: string | undefined;
  if (usdcLeg) {
    usdcSource = input.makerSources.usdcTokenAccount;
    if (!usdcSource) {
      throw new FinalizedPreflightError('SOURCE_ACCOUNT_MISSING', 'Maker USDC source is missing.');
    }
    sourceChecks.push({
      mint: usdcLeg.mint,
      address: usdcSource,
      owner: input.offer.maker,
      amount: BigInt(usdcLeg.amountBaseUnits),
      exactAmount: false,
      delegate: settlementAuthority,
      delegatedAmount: BigInt(usdcLeg.amountBaseUnits),
    });
  }
  const snapshot = await loadCommonSnapshot({
    ...input,
    maker: input.offer.maker,
    mints: [targetMint, ...giveLegs.map(({ mint }) => mint)],
    sourceChecks,
    destinationChecks: [
      {
        mint: targetMint,
        owner: input.offer.maker,
        address: deriveAssociatedTokenAddress({
          owner: input.offer.maker,
          mint: targetMint,
        }).toBase58(),
      },
      ...giveLegs.map((leg) => ({
        mint: leg.mint,
        owner: input.acceptor,
        address: deriveAssociatedTokenAddress({
          owner: input.acceptor,
          mint: leg.mint,
        }).toBase58(),
      })),
      ...(usdcLeg === undefined
        ? []
        : [
            {
              mint: usdcLeg.mint,
              owner: input.acceptor,
              address: deriveAssociatedTokenAddress({
                owner: input.acceptor,
                mint: usdcLeg.mint,
              }).toBase58(),
            },
          ]),
    ],
    ...(usdcLeg === undefined ? {} : { fungibleMints: [usdcLeg.mint] }),
    minContextSlot: Math.max(target.slot, input.minContextSlot ?? 0),
    includeMakerState: true,
    offer: input.offer,
  });
  if (snapshot.minNonce > BigInt(input.offer.nonce)) {
    throw new FinalizedPreflightError('OFFER_UNAVAILABLE', 'Maker nonce invalidated this offer.');
  }
  if (snapshot.chainUnix >= BigInt(input.offer.expiryUnix)) {
    throw new FinalizedPreflightError(
      'OFFER_EXPIRED',
      'Offer expired according to finalized chain time.',
    );
  }
  let usdc: FinalizedAcceptState['usdc'];
  if (usdcLeg) {
    usdc = {
      mint: usdcLeg.mint,
      source: usdcSource!,
      decimals: snapshot.mintDecimals.get(usdcLeg.mint)!,
      amountBaseUnits: usdcLeg.amountBaseUnits,
    };
  }
  return {
    checkedSlot: snapshot.slot,
    chainUnix: snapshot.chainUnix,
    targetSource: target.sources.get(targetMint)!,
    targetAllowlist: snapshot.allowlists.get(targetMint)!,
    giveNfts: giveLegs.map((leg) => ({
      mint: leg.mint,
      source: sourceByMint.get(leg.mint)!,
      allowlist: snapshot.allowlists.get(leg.mint)!,
    })),
    ...(usdc === undefined ? {} : { usdc }),
  };
}
