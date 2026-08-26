import { createHash } from 'node:crypto';

import {
  base64ToBytes,
  bytesEqual,
  decodeBase58Bytes,
  encodeBase58,
  encodeCanonicalOffer,
  type CanonicalOffer,
} from '@desk/domain';
import {
  AllowlistKind,
  assertOfferCreationAtomicFillLookupSnapshot,
  BPF_LOADER_UPGRADEABLE_PROGRAM_ID,
} from '@desk/solana-client';
import { AddressLookupTableAccount, AddressLookupTableProgram, PublicKey } from '@solana/web3.js';
import { z } from 'zod';

import type { LookupTableSnapshot, SourceAccounts } from './schemas.js';

const CLASSIC_SPL_CAPABILITY = 1;
const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';
const METADATA_PROGRAM_ID = 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s';
const METADATA_V1_KEY = 4;
const NON_FUNGIBLE_TOKEN_STANDARD = 0;
const NON_FUNGIBLE_EDITION_TOKEN_STANDARD = 3;
const MAX_COHERENT_SNAPSHOT_ATTEMPTS = 3;

export type OfferChainValidation = {
  readonly checkedAt: string;
  readonly checkedSlot: string;
  readonly chainUnix: string;
  readonly minNonce: string;
  readonly usdcDecimals: number | null;
};

export type OfferChainValidationInput = {
  readonly offer: CanonicalOffer;
  readonly sourceAccounts: SourceAccounts;
  /** Required by the create-offer API; optional for legacy direct validator fixtures. */
  readonly lookupTable?: LookupTableSnapshot;
};

export class OfferChainValidationError extends Error {
  public readonly code: string;
  public readonly retryable: boolean;

  public constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = 'OfferChainValidationError';
    this.code = code;
    this.retryable = retryable;
  }
}

export interface OfferChainValidator {
  checkHealth(): Promise<boolean>;
  validateForCreation(input: OfferChainValidationInput): Promise<OfferChainValidation>;
}

/** Safe default for a deployment that has not wired RPC validation. */
export class FailClosedOfferChainValidator implements OfferChainValidator {
  public async checkHealth(): Promise<boolean> {
    return false;
  }

  public async validateForCreation(): Promise<never> {
    throw new OfferChainValidationError(
      'CHAIN_VALIDATION_UNAVAILABLE',
      'Chain validation is not configured; offer publication is disabled.',
      true,
    );
  }
}

const RpcEnvelopeSchema = z
  .object({
    jsonrpc: z.literal('2.0'),
    id: z.number(),
    result: z.unknown().optional(),
    error: z
      .object({ code: z.number(), message: z.string(), data: z.unknown().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

const ParsedAccountSchema = z
  .object({
    owner: z.string(),
    executable: z.boolean(),
    data: z
      .object({
        program: z.string(),
        parsed: z.object({ type: z.string(), info: z.unknown() }).passthrough(),
      })
      .passthrough(),
  })
  .passthrough();

const RawAccountSchema = z
  .object({
    owner: z.string(),
    executable: z.boolean(),
    data: z.tuple([z.string(), z.literal('base64')]),
  })
  .passthrough();

const ParsedMultipleAccountsSchema = z.object({
  context: z.object({ slot: z.number().int().nonnegative().safe() }).passthrough(),
  value: z.array(ParsedAccountSchema.nullable()),
});

const RawMultipleAccountsSchema = z.object({
  context: z.object({ slot: z.number().int().nonnegative().safe() }).passthrough(),
  value: z.array(RawAccountSchema.nullable()),
});

const MintInfoSchema = z
  .object({
    supply: z.string().regex(/^(0|[1-9][0-9]*)$/),
    decimals: z.number().int().min(0).max(255),
  })
  .passthrough();

const TokenAmountSchema = z
  .object({
    amount: z.string().regex(/^(0|[1-9][0-9]*)$/),
    decimals: z.number().int().min(0).max(255),
  })
  .passthrough();

const TokenAccountInfoSchema = z
  .object({
    mint: z.string(),
    owner: z.string(),
    state: z.string(),
    tokenAmount: TokenAmountSchema,
    delegate: z.string().optional(),
    delegatedAmount: TokenAmountSchema.optional(),
  })
  .passthrough();

class AccountReader {
  readonly #bytes: Uint8Array;
  #offset: number;

  public constructor(bytes: Uint8Array, accountName: string) {
    const discriminator = createHash('sha256')
      .update(`account:${accountName}`)
      .digest()
      .subarray(0, 8);
    if (bytes.length < 8 || !bytesEqual(bytes.subarray(0, 8), discriminator)) {
      throw new OfferChainValidationError(
        'CHAIN_ACCOUNT_INVALID',
        `${accountName} has the wrong account discriminator.`,
      );
    }
    this.#bytes = bytes;
    this.#offset = 8;
  }

  public pubkey(field: string): string {
    return encodeBase58(this.bytes(32, field));
  }

  public u8(field: string): number {
    return this.bytes(1, field)[0]!;
  }

  public u16(field: string): number {
    const bytes = this.bytes(2, field);
    return bytes[0]! | (bytes[1]! << 8);
  }

  public u64(field: string): string {
    const bytes = this.bytes(8, field);
    let value = 0n;
    for (let index = 7; index >= 0; index -= 1) value = (value << 8n) | BigInt(bytes[index]!);
    return value.toString();
  }

  public bytes(length: number, field: string): Uint8Array {
    if (this.#offset + length > this.#bytes.length) {
      throw new OfferChainValidationError(
        'CHAIN_ACCOUNT_INVALID',
        `Account data is truncated at ${field}.`,
      );
    }
    const result = this.#bytes.slice(this.#offset, this.#offset + length);
    this.#offset += length;
    return result;
  }
}

class BorshReader {
  readonly #bytes: Uint8Array;
  #offset = 0;

  public constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }

  public get remaining(): number {
    return this.#bytes.length - this.#offset;
  }

  public bytes(length: number, field: string): Uint8Array {
    if (!Number.isSafeInteger(length) || length < 0 || length > this.remaining) {
      throw new OfferChainValidationError(
        'INVALID_NFT_METADATA',
        `Metadata account is truncated or malformed at ${field}.`,
      );
    }
    const value = this.#bytes.slice(this.#offset, this.#offset + length);
    this.#offset += length;
    return value;
  }

  public u8(field: string): number {
    return this.bytes(1, field)[0]!;
  }

  public u16(field: string): number {
    const bytes = this.bytes(2, field);
    return bytes[0]! | (bytes[1]! << 8);
  }

  public u32(field: string): number {
    const bytes = this.bytes(4, field);
    return (bytes[0]! | (bytes[1]! << 8) | (bytes[2]! << 16) | (bytes[3]! << 24)) >>> 0;
  }

  public bool(field: string): boolean {
    const value = this.u8(field);
    if (value !== 0 && value !== 1) {
      throw new OfferChainValidationError(
        'INVALID_NFT_METADATA',
        `Metadata boolean ${field} is invalid.`,
      );
    }
    return value === 1;
  }

  public pubkey(field: string): string {
    return encodeBase58(this.bytes(32, field));
  }

  public skipString(field: string, maximumBytes: number): void {
    const length = this.u32(`${field}.length`);
    if (length > maximumBytes) {
      throw new OfferChainValidationError(
        'INVALID_NFT_METADATA',
        `Metadata string ${field} exceeds its maximum encoded size.`,
      );
    }
    const bytes = this.bytes(length, field);
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new OfferChainValidationError(
        'INVALID_NFT_METADATA',
        `Metadata string ${field} is not valid UTF-8.`,
      );
    }
  }

  public option<T>(field: string, read: () => T): T | null {
    const tag = this.u8(`${field}.option`);
    if (tag === 0) return null;
    if (tag !== 1) {
      throw new OfferChainValidationError(
        'INVALID_NFT_METADATA',
        `Metadata option ${field} is invalid.`,
      );
    }
    return read();
  }
}

type RpcFetch = typeof globalThis.fetch;

export type SolanaRpcOfferChainValidatorOptions = {
  readonly rpcUrl: string;
  readonly programId: string;
  readonly clusterGenesisHash: string;
  readonly usdcMint: string;
  readonly maxGiveNfts: number;
  readonly allowedTokenPrograms: readonly string[];
  readonly fetch?: RpcFetch;
  readonly timeoutMs?: number;
  readonly now?: () => Date;
};

type AllowlistCandidate = {
  readonly mint: string;
  readonly kind: 0 | 1;
  readonly key: string;
  readonly address: string;
  readonly bump: number;
};

type ValidatedAllowlistSelection = Readonly<{
  kind: AllowlistKind;
  key: string;
}>;

type NftMetadataRecord = {
  readonly mint: string;
  readonly collectionMint: string | null;
  readonly collectionVerified: boolean;
};

export function deriveSettlementAuthority(programId: string): string {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('authority')],
    new PublicKey(programId),
  )[0].toBase58();
}

/**
 * Standard JSON-RPC validator for V1 classic-SPL NFTs. ProtocolConfig,
 * MakerState, Metaplex metadata, receipts, and AllowlistEntry PDAs are read
 * directly at finalized commitment; unknown layouts fail closed.
 */
export class SolanaRpcOfferChainValidator implements OfferChainValidator {
  readonly #rpcUrl: string;
  readonly #programId: string;
  readonly #programPublicKey: PublicKey;
  readonly #settlementAuthority: string;
  readonly #clusterGenesisHash: string;
  readonly #usdcMint: string;
  readonly #maxGiveNfts: number;
  readonly #allowedTokenPrograms: readonly string[];
  readonly #allowedTokenProgramSet: ReadonlySet<string>;
  readonly #fetch: RpcFetch;
  readonly #timeoutMs: number;
  readonly #now: () => Date;
  #requestId = 0;

  public constructor(options: SolanaRpcOfferChainValidatorOptions) {
    this.#rpcUrl = options.rpcUrl;
    this.#programId = options.programId;
    this.#programPublicKey = new PublicKey(options.programId);
    this.#settlementAuthority = deriveSettlementAuthority(options.programId);
    this.#clusterGenesisHash = options.clusterGenesisHash;
    this.#usdcMint = options.usdcMint;
    this.#maxGiveNfts = options.maxGiveNfts;
    this.#allowedTokenPrograms = [...options.allowedTokenPrograms];
    this.#allowedTokenProgramSet = new Set(options.allowedTokenPrograms);
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#timeoutMs = options.timeoutMs ?? 8_000;
    this.#now = options.now ?? (() => new Date());
  }

  public async checkHealth(): Promise<boolean> {
    try {
      const [health, genesisHash] = await Promise.all([
        this.#rpc('getHealth', []),
        this.#rpc('getGenesisHash', []),
      ]);
      if (health !== 'ok' || genesisHash !== this.#clusterGenesisHash) return false;
      const configPda = this.#derivePda([Buffer.from('config')]);
      const accounts = RawMultipleAccountsSchema.parse(
        await this.#rpc('getMultipleAccounts', [
          [this.#programId, configPda.address],
          { encoding: 'base64', commitment: 'finalized' },
        ]),
      );
      const program = accounts.value[0];
      const config = accounts.value[1];
      if (
        program === null ||
        program === undefined ||
        !program.executable ||
        program.owner !== BPF_LOADER_UPGRADEABLE_PROGRAM_ID.toBase58() ||
        config == null
      ) {
        return false;
      }
      this.#validateProtocolConfig(config, configPda.bump);
      const usdcAccounts = ParsedMultipleAccountsSchema.parse(
        await this.#rpc('getMultipleAccounts', [
          [this.#usdcMint],
          {
            encoding: 'jsonParsed',
            commitment: 'finalized',
            minContextSlot: accounts.context.slot,
          },
        ]),
      );
      const usdcAccount = usdcAccounts.value[0];
      if (usdcAccount == null) return false;
      this.#configuredUsdcDecimals(usdcAccount);
      return true;
    } catch {
      return false;
    }
  }

  public async validateForCreation(
    input: OfferChainValidationInput,
  ): Promise<OfferChainValidation> {
    try {
      return await this.#validate(input);
    } catch (error) {
      if (error instanceof OfferChainValidationError) throw error;
      throw new OfferChainValidationError(
        'CHAIN_VALIDATION_UNAVAILABLE',
        'The chain validation RPC is unavailable or returned an unsupported account layout.',
        true,
      );
    }
  }

  async #validate(input: OfferChainValidationInput): Promise<OfferChainValidation> {
    const rpcGenesisHash = z.string().parse(await this.#rpc('getGenesisHash', []));
    if (rpcGenesisHash !== this.#clusterGenesisHash) {
      throw new OfferChainValidationError(
        'WRONG_RPC_CLUSTER',
        'RPC genesis hash does not match this API deployment.',
      );
    }
    if (
      input.offer.programId !== this.#programId ||
      input.offer.clusterGenesisHash !== this.#clusterGenesisHash
    ) {
      throw new OfferChainValidationError(
        'OFFER_DOMAIN_MISMATCH',
        'Offer program or cluster domain does not match this API deployment.',
      );
    }
    const usdcLeg = input.offer.give.find((leg) => leg.type === 'spl_token');
    if (usdcLeg !== undefined && usdcLeg.mint !== this.#usdcMint) {
      throw new OfferChainValidationError(
        'USDC_MINT_INVALID',
        'Offer USDC mint does not match the onchain protocol configuration.',
      );
    }

    const initialFloorRaw = await this.#rpc('getSlot', [{ commitment: 'finalized' }]);
    let snapshotFloor = z.number().int().nonnegative().safe().parse(initialFloorRaw);
    const nftLegs = [input.offer.get[0], ...input.offer.give.filter((leg) => leg.type === 'nft')];

    for (let attempt = 0; attempt < MAX_COHERENT_SNAPSHOT_ATTEMPTS; attempt += 1) {
      const metadata = await this.#loadAndValidateMetadata(nftLegs, snapshotFloor);
      const metadataByMint = new Map(metadata.records.map((record) => [record.mint, record]));
      const control = await this.#loadAndValidateControlAccounts(
        input,
        metadataByMint,
        metadata.slot,
      );
      const sourceValidation = await this.#validateEconomicAccounts(input, control.slot);
      if (input.lookupTable !== undefined) {
        await this.#assertDeterministicLookupTable(
          { ...input, lookupTable: input.lookupTable },
          control.allowlistByMint,
        );
      }
      const lookupValidation =
        input.lookupTable === undefined
          ? null
          : await this.#validateLookupTable(input.lookupTable, sourceValidation.slot);
      const observedSlots = [
        metadata.slot,
        control.slot,
        sourceValidation.slot,
        ...(lookupValidation === null ? [] : [lookupValidation.slot]),
      ];
      const snapshotSlot = observedSlots[0]!;
      if (
        snapshotSlot >= snapshotFloor &&
        observedSlots.every((observedSlot) => observedSlot === snapshotSlot)
      ) {
        const blockTimeRaw = await this.#rpc('getBlockTime', [snapshotSlot]);
        const blockTime = z.number().int().safe().nullable().parse(blockTimeRaw);
        if (blockTime === null) {
          throw new OfferChainValidationError(
            'CHAIN_CLOCK_UNAVAILABLE',
            'Finalized chain time is temporarily unavailable.',
            true,
          );
        }
        return {
          checkedAt: this.#now().toISOString(),
          checkedSlot: snapshotSlot.toString(),
          chainUnix: blockTime.toString(),
          minNonce: control.minNonce,
          usdcDecimals: sourceValidation.usdcDecimals,
        };
      }
      snapshotFloor = Math.max(snapshotFloor, ...observedSlots);
    }

    throw new OfferChainValidationError(
      'CHAIN_SNAPSHOT_UNAVAILABLE',
      'Finalized account state advanced during validation; retry a coherent snapshot.',
      true,
    );
  }

  async #loadAndValidateMetadata(
    nftLegs: readonly { readonly mint: string }[],
    minContextSlot: number,
  ): Promise<{ readonly slot: number; readonly records: readonly NftMetadataRecord[] }> {
    const metadataAddresses = nftLegs.map(({ mint }) => this.#metadataAddress(mint));
    const raw = RawMultipleAccountsSchema.parse(
      await this.#rpc('getMultipleAccounts', [
        metadataAddresses,
        { encoding: 'base64', commitment: 'finalized', minContextSlot },
      ]),
    );
    if (
      raw.value.length !== metadataAddresses.length ||
      raw.value.some((account) => account === null)
    ) {
      throw new OfferChainValidationError(
        'INVALID_NFT_METADATA',
        'Every NFT must have a finalized Metaplex metadata account.',
      );
    }
    return {
      slot: raw.context.slot,
      records: nftLegs.map(({ mint }, index) =>
        this.#parseMetadataAccount(raw.value[index]!, mint),
      ),
    };
  }

  async #loadAndValidateControlAccounts(
    input: OfferChainValidationInput,
    metadataByMint: ReadonlyMap<string, NftMetadataRecord>,
    minContextSlot: number,
  ): Promise<{
    readonly slot: number;
    readonly minNonce: string;
    readonly allowlistByMint: ReadonlyMap<string, ValidatedAllowlistSelection>;
  }> {
    const configPda = this.#derivePda([Buffer.from('config')]);
    const makerPda = this.#derivePda([
      Buffer.from('maker'),
      Buffer.from(decodeBase58Bytes(input.offer.maker, 32)),
    ]);
    const offerHash = createHash('sha256').update(encodeCanonicalOffer(input.offer)).digest();
    const fillReceiptPda = this.#derivePda([Buffer.from('fill'), offerHash]);
    const cancelReceiptPda = this.#derivePda([
      Buffer.from('cancel'),
      Buffer.from(decodeBase58Bytes(input.offer.maker, 32)),
      offerHash,
    ]);
    const candidates: AllowlistCandidate[] = [];
    for (const leg of [
      input.offer.get[0],
      ...input.offer.give.filter((item) => item.type === 'nft'),
    ]) {
      candidates.push(this.#allowlistCandidate(leg.mint, 1, leg.mint));
      const metadata = metadataByMint.get(leg.mint);
      const collectionMint = metadata?.collectionMint;
      if (
        metadata?.collectionVerified === true &&
        collectionMint !== null &&
        collectionMint !== undefined
      ) {
        candidates.push(this.#allowlistCandidate(leg.mint, 0, collectionMint));
      }
    }
    const addresses = [
      this.#programId,
      configPda.address,
      makerPda.address,
      fillReceiptPda.address,
      cancelReceiptPda.address,
      ...candidates.map(({ address }) => address),
    ];
    const raw = RawMultipleAccountsSchema.parse(
      await this.#rpc('getMultipleAccounts', [
        addresses,
        { encoding: 'base64', commitment: 'finalized', minContextSlot },
      ]),
    );
    if (raw.value.length !== addresses.length) {
      throw new OfferChainValidationError(
        'CHAIN_ACCOUNT_MISSING',
        'Control account response length did not match the request.',
      );
    }
    const program = raw.value[0];
    const config = raw.value[1];
    const maker = raw.value[2];
    if (
      program === null ||
      program === undefined ||
      !program.executable ||
      program.owner !== BPF_LOADER_UPGRADEABLE_PROGRAM_ID.toBase58()
    ) {
      throw new OfferChainValidationError(
        'PROGRAM_NOT_EXECUTABLE',
        'The configured settlement program is not an executable upgradeable-loader program.',
      );
    }
    if (config === null || config === undefined || maker === null || maker === undefined) {
      throw new OfferChainValidationError(
        'CHAIN_ACCOUNT_MISSING',
        'ProtocolConfig or MakerState is not initialized.',
      );
    }
    this.#validateProtocolConfig(config, configPda.bump);
    const minNonce = this.#validateMakerState(maker, input.offer.maker, makerPda.bump);
    const fillReceipt = raw.value[3];
    const cancelReceipt = raw.value[4];
    this.#assertReceiptAbsent(fillReceipt, 'fill');
    this.#assertReceiptAbsent(cancelReceipt, 'cancel');

    const candidateAccounts = raw.value.slice(5);
    const allowlistByMint = new Map<string, ValidatedAllowlistSelection>();
    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index]!;
      const account = candidateAccounts[index];
      if (account === null || account === undefined || this.#isClaimableSystemPda(account)) {
        continue;
      }
      const entry = this.#parseAllowlistAccount(account);
      if (
        entry.kind !== candidate.kind ||
        entry.key !== candidate.key ||
        entry.bump !== candidate.bump ||
        !entry.active ||
        (entry.capabilities & CLASSIC_SPL_CAPABILITY) === 0
      ) {
        continue;
      }
      if (candidate.kind === 0) {
        const metadata = metadataByMint.get(candidate.mint);
        if (
          metadata === undefined ||
          !metadata.collectionVerified ||
          metadata.collectionMint !== candidate.key
        ) {
          continue;
        }
      }
      const existing = allowlistByMint.get(candidate.mint);
      if (
        existing === undefined ||
        (candidate.kind === 1 && existing.kind !== AllowlistKind.Mint)
      ) {
        allowlistByMint.set(candidate.mint, {
          kind: candidate.kind === 1 ? AllowlistKind.Mint : AllowlistKind.VerifiedCollection,
          key: candidate.key,
        });
      }
    }
    for (const mint of new Set([
      input.offer.get[0].mint,
      ...input.offer.give.filter((leg) => leg.type === 'nft').map((leg) => leg.mint),
    ])) {
      if (!allowlistByMint.has(mint)) {
        throw new OfferChainValidationError(
          'ASSET_NOT_ALLOWLISTED',
          `Asset ${mint} has no active classic-SPL onchain allowlist entry.`,
        );
      }
    }
    return { slot: raw.context.slot, minNonce, allowlistByMint };
  }

  async #assertDeterministicLookupTable(
    input: OfferChainValidationInput & { readonly lookupTable: LookupTableSnapshot },
    allowlistByMint: ReadonlyMap<string, ValidatedAllowlistSelection>,
  ): Promise<void> {
    const sourceByMint = new Map(
      input.sourceAccounts.giveNfts.map((source) => [source.mint, source.tokenAccount] as const),
    );
    if (sourceByMint.size !== input.sourceAccounts.giveNfts.length) {
      throw new OfferChainValidationError(
        'ADDRESS_LOOKUP_INVALID',
        'Maker lookup sources contain a duplicate mint.',
      );
    }
    const targetAllowlist = allowlistByMint.get(input.offer.get[0].mint);
    if (targetAllowlist === undefined) {
      throw new OfferChainValidationError(
        'ADDRESS_LOOKUP_INVALID',
        'Target NFT has no deterministic allowlist selection.',
      );
    }
    const giveNfts = input.offer.give
      .filter((leg) => leg.type === 'nft')
      .map((leg) => {
        const source = sourceByMint.get(leg.mint);
        const allowlist = allowlistByMint.get(leg.mint);
        if (source === undefined || allowlist === undefined) {
          throw new OfferChainValidationError(
            'ADDRESS_LOOKUP_INVALID',
            `Maker NFT ${leg.mint} has no deterministic source or allowlist selection.`,
          );
        }
        return { source, mint: leg.mint, allowlist };
      });
    const usdcLeg = input.offer.give.find((leg) => leg.type === 'spl_token');
    const usdc = (() => {
      if (usdcLeg === undefined) return undefined;
      if (input.sourceAccounts.usdcTokenAccount === undefined) {
        throw new OfferChainValidationError(
          'ADDRESS_LOOKUP_INVALID',
          'Maker USDC lookup source is missing.',
        );
      }
      return {
        source: input.sourceAccounts.usdcTokenAccount,
        mint: usdcLeg.mint,
      };
    })();
    try {
      await assertOfferCreationAtomicFillLookupSnapshot(input.lookupTable, {
        programId: this.#programId,
        expectedClusterGenesisHash: this.#clusterGenesisHash,
        canonicalOffer: encodeCanonicalOffer(input.offer),
        targetNftAllowlist: targetAllowlist,
        giveNfts,
        ...(usdc === undefined ? {} : { usdc }),
      });
    } catch (error) {
      if (error instanceof OfferChainValidationError) throw error;
      throw new OfferChainValidationError(
        'ADDRESS_LOOKUP_INVALID',
        'Lookup table contents do not match the deterministic offer role set.',
      );
    }
  }

  async #validateEconomicAccounts(
    input: OfferChainValidationInput,
    minContextSlot: number,
  ): Promise<{ readonly slot: number; readonly usdcDecimals: number | null }> {
    const nftLegs = [input.offer.get[0], ...input.offer.give.filter((leg) => leg.type === 'nft')];
    const usdcLeg = input.offer.give.find((leg) => leg.type === 'spl_token');
    const mintAddresses = [
      ...nftLegs.map((leg) => leg.mint),
      ...(usdcLeg === undefined ? [] : [usdcLeg.mint]),
    ];
    const sourceAddresses = [
      ...input.sourceAccounts.giveNfts.map(({ tokenAccount }) => tokenAccount),
      ...(input.sourceAccounts.usdcTokenAccount === undefined
        ? []
        : [input.sourceAccounts.usdcTokenAccount]),
    ];
    const allAddresses = [...mintAddresses, ...sourceAddresses];
    const accounts = ParsedMultipleAccountsSchema.parse(
      await this.#rpc('getMultipleAccounts', [
        allAddresses,
        { encoding: 'jsonParsed', commitment: 'finalized', minContextSlot },
      ]),
    );
    if (
      accounts.value.length !== allAddresses.length ||
      accounts.value.some((value) => value === null)
    ) {
      throw new OfferChainValidationError(
        'CHAIN_ACCOUNT_MISSING',
        'One or more mint/source accounts do not exist at finalized commitment.',
      );
    }
    const accountByAddress = new Map(
      allAddresses.map((address, index) => [address, accounts.value[index]!] as const),
    );

    for (const leg of nftLegs) {
      const account = accountByAddress.get(leg.mint)!;
      const mint = MintInfoSchema.safeParse(account.data.parsed.info);
      if (
        account.executable ||
        account.owner !== leg.tokenProgram ||
        !this.#allowedTokenProgramSet.has(account.owner) ||
        account.data.parsed.type !== 'mint' ||
        !mint.success ||
        mint.data.supply !== '1' ||
        mint.data.decimals !== 0
      ) {
        throw new OfferChainValidationError(
          'UNSUPPORTED_TOKEN_STANDARD',
          `Mint ${leg.mint} is not a supply=1, decimals=0 classic-SPL NFT.`,
        );
      }
    }

    const sourceByMint = new Map(
      input.sourceAccounts.giveNfts.map((source) => [source.mint, source.tokenAccount]),
    );
    for (const leg of input.offer.give.filter((candidate) => candidate.type === 'nft')) {
      const sourceAddress = sourceByMint.get(leg.mint);
      if (sourceAddress === undefined) {
        throw new OfferChainValidationError(
          'SOURCE_ACCOUNT_MISMATCH',
          `No source token account was supplied for ${leg.mint}.`,
        );
      }
      this.#assertSourceAccount(
        accountByAddress.get(sourceAddress)!,
        sourceAddress,
        leg.mint,
        leg.tokenProgram,
        input.offer.maker,
        '1',
        0,
      );
    }

    let usdcDecimals: number | null = null;
    if (usdcLeg !== undefined) {
      const mintAccount = accountByAddress.get(usdcLeg.mint)!;
      usdcDecimals = this.#configuredUsdcDecimals(mintAccount);
      const sourceAddress = input.sourceAccounts.usdcTokenAccount;
      if (sourceAddress === undefined) {
        throw new OfferChainValidationError(
          'SOURCE_ACCOUNT_MISMATCH',
          'USDC source account is required for a USDC leg.',
        );
      }
      this.#assertSourceAccount(
        accountByAddress.get(sourceAddress)!,
        sourceAddress,
        usdcLeg.mint,
        mintAccount.owner,
        input.offer.maker,
        usdcLeg.amountBaseUnits,
        usdcDecimals,
      );
    }
    return { slot: accounts.context.slot, usdcDecimals };
  }

  async #validateLookupTable(
    snapshot: LookupTableSnapshot,
    minContextSlot: number,
  ): Promise<{ readonly slot: number }> {
    const response = RawMultipleAccountsSchema.parse(
      await this.#rpc('getMultipleAccounts', [
        [snapshot.address],
        { encoding: 'base64', commitment: 'finalized', minContextSlot },
      ]),
    );
    const raw = response.value[0];
    if (response.value.length !== 1 || raw === null || raw === undefined) {
      throw new OfferChainValidationError(
        'ADDRESS_LOOKUP_NOT_READY',
        'The reviewed Address Lookup Table is not available at finalized commitment.',
        true,
      );
    }
    if (
      raw.executable ||
      raw.owner !== AddressLookupTableProgram.programId.toBase58() ||
      snapshot.addresses.length > 256
    ) {
      throw new OfferChainValidationError(
        'ADDRESS_LOOKUP_INVALID',
        'The reviewed account is not a valid Address Lookup Table.',
      );
    }

    let table: AddressLookupTableAccount;
    try {
      table = new AddressLookupTableAccount({
        key: new PublicKey(snapshot.address),
        state: AddressLookupTableAccount.deserialize(base64ToBytes(raw.data[0])),
      });
    } catch {
      throw new OfferChainValidationError(
        'ADDRESS_LOOKUP_INVALID',
        'The Address Lookup Table account data is malformed.',
      );
    }
    if (!table.isActive() || table.state.authority !== undefined) {
      throw new OfferChainValidationError(
        'ADDRESS_LOOKUP_INVALID',
        'Offer publication requires an active, frozen Address Lookup Table.',
      );
    }
    if (response.context.slot <= table.state.lastExtendedSlot) {
      throw new OfferChainValidationError(
        'ADDRESS_LOOKUP_NOT_READY',
        'The Address Lookup Table has not activated in a later finalized slot.',
        true,
      );
    }
    const actual = table.state.addresses.map((address) => address.toBase58());
    if (
      actual.length !== snapshot.addresses.length ||
      actual.some((address, index) => address !== snapshot.addresses[index]) ||
      new Set(actual).size !== actual.length
    ) {
      throw new OfferChainValidationError(
        'ADDRESS_LOOKUP_INVALID',
        'Finalized Address Lookup Table contents differ from the submitted ordered snapshot.',
      );
    }
    return { slot: response.context.slot };
  }

  #configuredUsdcDecimals(account: z.infer<typeof ParsedAccountSchema>): number {
    const parsedMint = MintInfoSchema.safeParse(account.data.parsed.info);
    if (
      account.executable ||
      !this.#allowedTokenProgramSet.has(account.owner) ||
      account.data.parsed.type !== 'mint' ||
      !parsedMint.success ||
      (parsedMint.data.decimals === 0 && BigInt(parsedMint.data.supply) <= 1n)
    ) {
      throw new OfferChainValidationError(
        'USDC_MINT_INVALID',
        'Configured USDC mint is invalid or has NFT-like supply and decimals.',
      );
    }
    return parsedMint.data.decimals;
  }

  #validateProtocolConfig(account: z.infer<typeof RawAccountSchema>, expectedBump: number): void {
    this.#assertProgramAccount(account, 'ProtocolConfig');
    const reader = new AccountReader(base64ToBytes(account.data[0]), 'ProtocolConfig');
    reader.pubkey('admin');
    const paused = reader.u8('paused');
    const feeBps = reader.u16('fee_bps');
    const usdcMint = reader.pubkey('usdc_mint');
    const genesisHash = encodeBase58(reader.bytes(32, 'cluster_genesis_hash'));
    const allowedPrograms = [
      reader.pubkey('allowed_token_programs[0]'),
      reader.pubkey('allowed_token_programs[1]'),
    ];
    const allowedCount = reader.u8('allowed_token_program_count');
    const maxGiveNfts = reader.u16('max_give_nfts');
    const bump = reader.u8('bump');
    if (
      paused !== 0 ||
      feeBps !== 0 ||
      usdcMint !== this.#usdcMint ||
      genesisHash !== this.#clusterGenesisHash ||
      maxGiveNfts !== this.#maxGiveNfts ||
      bump !== expectedBump ||
      allowedCount !== this.#allowedTokenPrograms.length ||
      this.#allowedTokenPrograms.some((program, index) => allowedPrograms[index] !== program)
    ) {
      throw new OfferChainValidationError(
        paused !== 0 ? 'PROTOCOL_PAUSED' : 'PROTOCOL_CONFIG_MISMATCH',
        'Finalized ProtocolConfig does not match this API deployment.',
      );
    }
  }

  #validateMakerState(
    account: z.infer<typeof RawAccountSchema>,
    maker: string,
    expectedBump: number,
  ): string {
    this.#assertProgramAccount(account, 'MakerState');
    const reader = new AccountReader(base64ToBytes(account.data[0]), 'MakerState');
    if (reader.pubkey('maker') !== maker) {
      throw new OfferChainValidationError('CHAIN_ACCOUNT_INVALID', 'MakerState maker mismatch.');
    }
    const minNonce = reader.u64('min_nonce');
    if (reader.u8('bump') !== expectedBump) {
      throw new OfferChainValidationError('CHAIN_ACCOUNT_INVALID', 'MakerState bump mismatch.');
    }
    return minNonce;
  }

  #parseMetadataAccount(
    account: z.infer<typeof RawAccountSchema>,
    expectedMint: string,
  ): NftMetadataRecord {
    if (account.executable || account.owner !== METADATA_PROGRAM_ID) {
      throw new OfferChainValidationError(
        'INVALID_NFT_METADATA',
        `Metadata for ${expectedMint} is not owned by the Metaplex metadata program.`,
      );
    }
    const bytes = base64ToBytes(account.data[0]);
    if (bytes.length > 16 * 1024) {
      throw new OfferChainValidationError(
        'INVALID_NFT_METADATA',
        `Metadata for ${expectedMint} exceeds the supported account size.`,
      );
    }
    const reader = new BorshReader(bytes);
    if (reader.u8('key') !== METADATA_V1_KEY) {
      throw new OfferChainValidationError(
        'INVALID_NFT_METADATA',
        `Metadata for ${expectedMint} is not a MetadataV1 account.`,
      );
    }
    reader.pubkey('update_authority');
    if (reader.pubkey('mint') !== expectedMint) {
      throw new OfferChainValidationError(
        'INVALID_NFT_METADATA',
        `Metadata mint does not match ${expectedMint}.`,
      );
    }
    reader.skipString('name', 256);
    reader.skipString('symbol', 128);
    reader.skipString('uri', 2_048);
    reader.u16('seller_fee_basis_points');
    reader.option('creators', () => {
      const count = reader.u32('creators.length');
      if (count > 5) {
        throw new OfferChainValidationError(
          'INVALID_NFT_METADATA',
          `Metadata for ${expectedMint} has too many creators.`,
        );
      }
      for (let index = 0; index < count; index += 1) {
        reader.pubkey(`creators[${index}].address`);
        reader.bool(`creators[${index}].verified`);
        reader.u8(`creators[${index}].share`);
      }
      return true;
    });
    reader.bool('primary_sale_happened');
    reader.bool('is_mutable');

    if (reader.remaining === 0) {
      return { mint: expectedMint, collectionMint: null, collectionVerified: false };
    }
    reader.option('edition_nonce', () => reader.u8('edition_nonce.value'));
    const tokenStandard =
      reader.remaining === 0
        ? null
        : reader.option('token_standard', () => reader.u8('token_standard.value'));
    if (
      tokenStandard !== null &&
      tokenStandard !== NON_FUNGIBLE_TOKEN_STANDARD &&
      tokenStandard !== NON_FUNGIBLE_EDITION_TOKEN_STANDARD
    ) {
      throw new OfferChainValidationError(
        'UNSUPPORTED_TOKEN_STANDARD',
        `Metadata for ${expectedMint} is not a non-programmable NFT.`,
      );
    }
    const collection =
      reader.remaining === 0
        ? null
        : reader.option('collection', () => ({
            verified: reader.bool('collection.verified'),
            key: reader.pubkey('collection.key'),
          }));
    return {
      mint: expectedMint,
      collectionMint: collection?.key ?? null,
      collectionVerified: collection?.verified ?? false,
    };
  }

  #parseAllowlistAccount(account: z.infer<typeof RawAccountSchema>): {
    readonly kind: number;
    readonly key: string;
    readonly active: boolean;
    readonly capabilities: number;
    readonly bump: number;
  } {
    this.#assertProgramAccount(account, 'AllowlistEntry');
    const reader = new AccountReader(base64ToBytes(account.data[0]), 'AllowlistEntry');
    const kind = reader.u8('kind');
    const key = reader.pubkey('key');
    const activeByte = reader.u8('active');
    const capabilities = reader.u16('capabilities');
    reader.pubkey('added_by');
    const bump = reader.u8('bump');
    if (activeByte !== 0 && activeByte !== 1) {
      throw new OfferChainValidationError(
        'CHAIN_ACCOUNT_INVALID',
        'AllowlistEntry active flag is invalid.',
      );
    }
    return { kind, key, active: activeByte === 1, capabilities, bump };
  }

  #assertProgramAccount(account: z.infer<typeof RawAccountSchema>, name: string): void {
    if (account.executable || account.owner !== this.#programId) {
      throw new OfferChainValidationError(
        'CHAIN_ACCOUNT_INVALID',
        `${name} is not owned by the configured settlement program.`,
      );
    }
  }

  #assertReceiptAbsent(
    account: z.infer<typeof RawAccountSchema> | null | undefined,
    kind: 'fill' | 'cancel',
  ): void {
    if (account === null || account === undefined || this.#isClaimableSystemPda(account)) return;
    if (account.owner === this.#programId) {
      throw new OfferChainValidationError(
        kind === 'fill' ? 'OFFER_ALREADY_SETTLED' : 'OFFER_CANCELLED',
        kind === 'fill'
          ? 'A finalized FillReceipt already exists for this offer.'
          : 'A finalized CancelReceipt already exists for this offer.',
      );
    }
    throw new OfferChainValidationError(
      'CHAIN_ACCOUNT_INVALID',
      `${kind === 'fill' ? 'FillReceipt' : 'CancelReceipt'} PDA has an unexpected owner or data.`,
    );
  }

  #isClaimableSystemPda(account: z.infer<typeof RawAccountSchema>): boolean {
    return (
      !account.executable &&
      account.owner === SYSTEM_PROGRAM_ID &&
      base64ToBytes(account.data[0]).length === 0
    );
  }

  #allowlistCandidate(mint: string, kind: 0 | 1, key: string): AllowlistCandidate {
    const pda = this.#derivePda([
      Buffer.from('allow'),
      Buffer.from([kind]),
      Buffer.from(decodeBase58Bytes(key, 32)),
    ]);
    return {
      mint,
      kind,
      key,
      ...pda,
    };
  }

  #metadataAddress(mint: string): string {
    const metadataProgram = new PublicKey(METADATA_PROGRAM_ID);
    return PublicKey.findProgramAddressSync(
      [
        Buffer.from('metadata'),
        metadataProgram.toBuffer(),
        Buffer.from(decodeBase58Bytes(mint, 32)),
      ],
      metadataProgram,
    )[0].toBase58();
  }

  #derivePda(seeds: readonly Uint8Array[]): { readonly address: string; readonly bump: number } {
    const [address, bump] = PublicKey.findProgramAddressSync(
      seeds.map((seed) => Buffer.from(seed)),
      this.#programPublicKey,
    );
    return { address: address.toBase58(), bump };
  }

  #assertSourceAccount(
    account: z.infer<typeof ParsedAccountSchema>,
    sourceAddress: string,
    expectedMint: string,
    expectedTokenProgram: string,
    expectedOwner: string,
    requiredAmount: string,
    expectedDecimals: number,
  ): void {
    const parsed = TokenAccountInfoSchema.safeParse(account.data.parsed.info);
    if (
      account.executable ||
      account.owner !== expectedTokenProgram ||
      account.data.parsed.type !== 'account' ||
      !parsed.success ||
      parsed.data.mint !== expectedMint ||
      parsed.data.owner !== expectedOwner ||
      parsed.data.state !== 'initialized' ||
      parsed.data.tokenAmount.decimals !== expectedDecimals ||
      BigInt(parsed.data.tokenAmount.amount) < BigInt(requiredAmount) ||
      parsed.data.delegate !== this.#settlementAuthority ||
      parsed.data.delegatedAmount === undefined ||
      BigInt(parsed.data.delegatedAmount.amount) < BigInt(requiredAmount)
    ) {
      throw new OfferChainValidationError(
        'OFFER_STALE_DELEGATE',
        `Source account ${sourceAddress} does not have the required owner, balance, and delegate.`,
      );
    }
  }

  async #rpc(method: string, params: readonly unknown[]): Promise<unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      const response = await this.#fetch(this.#rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++this.#requestId, method, params }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`RPC HTTP ${response.status}`);
      const envelope = RpcEnvelopeSchema.parse(await response.json());
      if (envelope.error !== undefined || !('result' in envelope)) {
        throw new Error(`RPC method ${method} failed`);
      }
      return envelope.result;
    } finally {
      clearTimeout(timeout);
    }
  }
}
