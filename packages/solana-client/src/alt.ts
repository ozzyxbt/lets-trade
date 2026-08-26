import { base64ToBytes, decodeCanonicalOffer } from '@desk/domain';
import {
  AddressLookupTableAccount,
  AddressLookupTableProgram,
  type PublicKey,
  type PublicKeyInitData,
  type TransactionInstruction,
} from '@solana/web3.js';

import { SolanaClientError } from './errors.js';
import { decodeFillOfferInstructionData } from './instructions.js';
import { toPublicKey } from './pda.js';
import {
  assertAddressLookupTableSnapshot,
  type AddressLookupTableSnapshot,
  type ReviewedAddressLookupTable,
} from './v0.js';

export const ADDRESS_LOOKUP_TABLE_MAX_ADDRESSES = 256;
export const ADDRESS_LOOKUP_TABLE_EXTEND_CHUNK_SIZE = 20;

const U64_MAX = 0xffff_ffff_ffff_ffffn;

export type AddressLookupTableLifecycleStep = Readonly<{
  kind: 'create' | 'extend' | 'freeze';
  instructions: readonly TransactionInstruction[];
  expectedAddressCount: number;
}>;

export type FrozenAddressLookupTableLifecyclePlan = Readonly<{
  tableAddress: PublicKey;
  authority: PublicKey;
  payer: PublicKey;
  recentSlot: bigint;
  addresses: readonly PublicKey[];
  snapshot: AddressLookupTableSnapshot;
  steps: readonly AddressLookupTableLifecycleStep[];
}>;

function parseSlot(value: bigint | number, field: string): bigint {
  if (
    (typeof value === 'number' && (!Number.isSafeInteger(value) || value < 0)) ||
    (typeof value === 'bigint' && (value < 0n || value > U64_MAX))
  ) {
    throw new SolanaClientError('ADDRESS_LOOKUP_MISMATCH', `${field} is not a valid u64 slot.`);
  }
  return BigInt(value);
}

function exactUniqueAddresses(values: readonly PublicKeyInitData[], field: string): PublicKey[] {
  if (values.length === 0 || values.length > ADDRESS_LOOKUP_TABLE_MAX_ADDRESSES) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      `${field} must contain 1..${ADDRESS_LOOKUP_TABLE_MAX_ADDRESSES} addresses.`,
    );
  }
  const addresses = values.map((value, index) => toPublicKey(value, `${field} ${index}`));
  const seen = new Set<string>();
  for (const address of addresses) {
    const encoded = address.toBase58();
    if (seen.has(encoded)) {
      throw new SolanaClientError(
        'ADDRESS_LOOKUP_MISMATCH',
        `${field} contains a duplicate address.`,
      );
    }
    seen.add(encoded);
  }
  return addresses;
}

/**
 * Produces deterministic, separately signable create/extend/freeze steps.
 * Freeze is deliberately a final step: callers must finalize every extension
 * and observe the table in a later slot before submitting it.
 */
export function planFrozenAddressLookupTableLifecycle(input: {
  authority: PublicKeyInitData;
  payer: PublicKeyInitData;
  recentSlot: bigint | number;
  makerKnownAddresses: readonly PublicKeyInitData[];
}): FrozenAddressLookupTableLifecyclePlan {
  const authority = toPublicKey(input.authority, 'lookup table authority');
  const payer = toPublicKey(input.payer, 'lookup table payer');
  const recentSlot = parseSlot(input.recentSlot, 'recentSlot');
  const addresses = exactUniqueAddresses(input.makerKnownAddresses, 'maker-known addresses');
  const [createInstruction, tableAddress] = AddressLookupTableProgram.createLookupTable({
    authority,
    payer,
    recentSlot,
  });

  const steps: AddressLookupTableLifecycleStep[] = [
    { kind: 'create', instructions: [createInstruction], expectedAddressCount: 0 },
  ];
  for (
    let offset = 0;
    offset < addresses.length;
    offset += ADDRESS_LOOKUP_TABLE_EXTEND_CHUNK_SIZE
  ) {
    const chunk = addresses.slice(offset, offset + ADDRESS_LOOKUP_TABLE_EXTEND_CHUNK_SIZE);
    steps.push({
      kind: 'extend',
      instructions: [
        AddressLookupTableProgram.extendLookupTable({
          authority,
          payer,
          lookupTable: tableAddress,
          addresses: chunk,
        }),
      ],
      expectedAddressCount: offset + chunk.length,
    });
  }
  steps.push({
    kind: 'freeze',
    instructions: [
      AddressLookupTableProgram.freezeLookupTable({ authority, lookupTable: tableAddress }),
    ],
    expectedAddressCount: addresses.length,
  });

  return {
    tableAddress,
    authority,
    payer,
    recentSlot,
    addresses,
    snapshot: { address: tableAddress, addresses },
    steps,
  };
}

function eligibleLookupAddresses(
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
  const addresses: PublicKey[] = [];
  for (const instruction of instructions) {
    for (const account of instruction.keys) {
      const encoded = account.pubkey.toBase58();
      if (signers.has(encoded) || invokedPrograms.has(encoded) || seen.has(encoded)) continue;
      seen.add(encoded);
      addresses.push(account.pubkey);
    }
  }
  return addresses;
}

/**
 * Derives the only table contents permitted for an open-offer atomic fill.
 * Accept-time-only sources/destinations stay static; all remaining eligible
 * accounts are ordered by first instruction appearance and are maker-known.
 */
export function deriveAtomicFillMakerKnownLookupAddresses(input: {
  payer: PublicKeyInitData;
  instructions: readonly TransactionInstruction[];
  canonicalOffer: Uint8Array;
}): PublicKey[] {
  if (input.instructions.length < 2) {
    throw new SolanaClientError('WRONG_INSTRUCTION_ORDER', 'Fill transaction is incomplete.');
  }
  const payer = toPublicKey(input.payer, 'transaction payer');
  const fill = input.instructions.at(-1)!;
  const { canonicalOffer } = decodeFillOfferInstructionData(new Uint8Array(fill.data));
  if (
    canonicalOffer.length !== input.canonicalOffer.length ||
    canonicalOffer.some((byte, index) => byte !== input.canonicalOffer[index])
  ) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Fill bytes differ from the reviewed offer.');
  }

  const offer = decodeCanonicalOffer(input.canonicalOffer);
  const giveNftCount = offer.give.filter((leg) => leg.type === 'nft').length;
  const hasUsdc = offer.give.some((leg) => leg.type === 'spl_token');
  const expectedAccountCount = 11 + (1 + giveNftCount) * 5 + (hasUsdc ? 3 : 0);
  if (fill.keys.length !== expectedAccountCount || !fill.keys[1]?.pubkey.equals(payer)) {
    throw new SolanaClientError(
      'WRONG_ACCOUNTS',
      'Fill accounts do not match the V1 maker-known address layout.',
    );
  }

  const acceptTimeOnly = new Set<string>([fill.keys[11]!.pubkey.toBase58()]);
  for (let index = 0; index < giveNftCount; index += 1) {
    acceptTimeOnly.add(fill.keys[16 + index * 5 + 1]!.pubkey.toBase58());
  }
  if (hasUsdc) {
    acceptTimeOnly.add(fill.keys[16 + giveNftCount * 5 + 1]!.pubkey.toBase58());
  }

  return eligibleLookupAddresses(input.instructions, payer).filter(
    (address) => !acceptTimeOnly.has(address.toBase58()),
  );
}

export type AddressLookupTableAuthorityRequirement =
  | Readonly<{ kind: 'frozen' }>
  | Readonly<{ kind: 'authority'; authority: PublicKeyInitData }>;

export type RpcReviewedAddressLookupTable = ReviewedAddressLookupTable &
  Readonly<{
    observedSlot: number;
    authorityRequirement: AddressLookupTableAuthorityRequirement;
  }>;

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseRpcAccountResponse(raw: unknown): {
  contextSlot: number;
  owner: string;
  executable: boolean;
  data: Uint8Array;
} | null {
  if (!isObject(raw) || raw.jsonrpc !== '2.0') {
    throw new SolanaClientError('RPC_ERROR', 'ALT RPC response is invalid.');
  }
  if (isObject(raw.error)) {
    throw new SolanaClientError('RPC_ERROR', 'ALT RPC request returned an error.');
  }
  if (!isObject(raw.result) || !isObject(raw.result.context)) {
    throw new SolanaClientError('RPC_ERROR', 'ALT RPC result context is invalid.');
  }
  const contextSlot = raw.result.context.slot;
  if (!Number.isSafeInteger(contextSlot) || (contextSlot as number) < 0) {
    throw new SolanaClientError('RPC_ERROR', 'ALT RPC context slot is invalid.');
  }
  if (raw.result.value === null) return null;
  if (!isObject(raw.result.value)) {
    throw new SolanaClientError('RPC_ERROR', 'ALT RPC account value is invalid.');
  }
  const { owner, executable, data } = raw.result.value;
  if (
    typeof owner !== 'string' ||
    typeof executable !== 'boolean' ||
    !Array.isArray(data) ||
    data.length !== 2 ||
    typeof data[0] !== 'string' ||
    data[0].length > 12_000 ||
    data[1] !== 'base64'
  ) {
    throw new SolanaClientError('RPC_ERROR', 'ALT RPC account encoding is invalid.');
  }
  let bytes: Uint8Array;
  try {
    bytes = base64ToBytes(data[0]);
  } catch (cause) {
    throw new SolanaClientError('RPC_ERROR', 'ALT RPC account data is not valid base64.', cause);
  }
  return { contextSlot: contextSlot as number, owner, executable, data: bytes };
}

function assertAuthority(
  account: AddressLookupTableAccount,
  requirement: AddressLookupTableAuthorityRequirement,
): void {
  const actual = account.state.authority;
  if (requirement.kind === 'frozen') {
    if (actual !== undefined) {
      throw new SolanaClientError(
        'ADDRESS_LOOKUP_MISMATCH',
        'Address lookup table is mutable; signing requires a frozen table.',
      );
    }
    return;
  }
  const expected = toPublicKey(requirement.authority, 'lookup table authority');
  if (actual === undefined || !actual.equals(expected)) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Address lookup table authority is not the reviewed authority.',
    );
  }
}

/** Loads and authenticates an ALT from finalized RPC state. */
export async function loadReviewedAddressLookupTable(input: {
  rpcUrl: string;
  snapshot: AddressLookupTableSnapshot;
  authorityRequirement: AddressLookupTableAuthorityRequirement;
  minContextSlot?: number;
  signal?: AbortSignal;
  fetch?: typeof globalThis.fetch;
}): Promise<RpcReviewedAddressLookupTable> {
  const rpcUrl = new URL(input.rpcUrl);
  if (rpcUrl.protocol !== 'http:' && rpcUrl.protocol !== 'https:') {
    throw new SolanaClientError('RPC_ERROR', 'Solana RPC must use HTTP(S).');
  }
  if (
    input.minContextSlot !== undefined &&
    (!Number.isSafeInteger(input.minContextSlot) || input.minContextSlot < 0)
  ) {
    throw new SolanaClientError('RPC_ERROR', 'ALT minimum context slot is invalid.');
  }
  const tableAddress = toPublicKey(input.snapshot.address, 'lookup table address');
  const request = input.fetch ?? globalThis.fetch;
  let response: Response;
  try {
    response = await request(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'desk-alt-review-v1',
        method: 'getAccountInfo',
        params: [
          tableAddress.toBase58(),
          {
            encoding: 'base64',
            commitment: 'finalized',
            ...(input.minContextSlot === undefined ? {} : { minContextSlot: input.minContextSlot }),
          },
        ],
      }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
  } catch (cause) {
    throw new SolanaClientError('RPC_ERROR', 'ALT RPC request failed.', cause);
  }
  if (!response.ok) {
    throw new SolanaClientError('RPC_ERROR', `ALT RPC returned HTTP ${response.status}.`);
  }

  let raw: unknown;
  try {
    raw = await response.json();
  } catch (cause) {
    throw new SolanaClientError('RPC_ERROR', 'ALT RPC response is not JSON.', cause);
  }
  const parsed = parseRpcAccountResponse(raw);
  if (parsed === null) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_REQUIRED',
      'Reviewed address lookup table is missing.',
    );
  }
  if (parsed.owner !== AddressLookupTableProgram.programId.toBase58() || parsed.executable) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Lookup table account owner or executable flag is invalid.',
    );
  }
  if (input.minContextSlot !== undefined && parsed.contextSlot < input.minContextSlot) {
    throw new SolanaClientError('RPC_ERROR', 'ALT RPC context is older than the required slot.');
  }

  let account: AddressLookupTableAccount;
  try {
    account = new AddressLookupTableAccount({
      key: tableAddress,
      state: AddressLookupTableAccount.deserialize(parsed.data),
    });
  } catch (cause) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Lookup table account data could not be decoded.',
      cause,
    );
  }
  const reviewed: RpcReviewedAddressLookupTable = {
    account,
    snapshot: input.snapshot,
    observedSlot: parsed.contextSlot,
    authorityRequirement: input.authorityRequirement,
  };
  assertAddressLookupTableSnapshot(reviewed);
  assertAuthority(account, input.authorityRequirement);
  if (
    !Number.isSafeInteger(account.state.lastExtendedSlot) ||
    account.state.lastExtendedSlot < 0 ||
    account.state.lastExtendedSlotStartIndex < 0 ||
    account.state.lastExtendedSlotStartIndex >= account.state.addresses.length
  ) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Lookup table slot metadata is invalid.',
    );
  }
  if (parsed.contextSlot <= account.state.lastExtendedSlot) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Lookup table extension is not activated in the observed finalized slot.',
    );
  }
  return reviewed;
}

/** Signing-specific shorthand: immutable contents eliminate post-review races. */
export async function loadFrozenAddressLookupTableForSigning(
  input: Omit<Parameters<typeof loadReviewedAddressLookupTable>[0], 'authorityRequirement'>,
): Promise<RpcReviewedAddressLookupTable> {
  return loadReviewedAddressLookupTable({ ...input, authorityRequirement: { kind: 'frozen' } });
}
