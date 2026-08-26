import {
  base64ToBytes,
  bytesEqual,
  bytesToBase64,
  decodeBase58Bytes,
  encodeBase58,
  sha256,
} from '@desk/domain';
import {
  BPF_LOADER_UPGRADEABLE_PROGRAM_ID,
  createAddressLookupTableLifecycleObservation,
  deriveProtocolConfigPda,
  mapSolanaError,
  SOLANA_PACKET_DATA_SIZE,
  SolanaClientError,
  type AddressLookupTableLifecycleObservation,
} from '@desk/solana-client';
import { AddressLookupTableAccount, AddressLookupTableProgram, PublicKey } from '@solana/web3.js';
import { z } from 'zod';

const RpcEnvelopeSchema = z
  .object({
    jsonrpc: z.literal('2.0'),
    result: z.unknown().optional(),
    error: z
      .object({ code: z.number().int(), message: z.string(), data: z.unknown().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

const ContextSchema = z.object({ slot: z.number().int().nonnegative() }).passthrough();

const LatestBlockhashResultSchema = z
  .object({
    context: ContextSchema,
    value: z
      .object({
        blockhash: z.string(),
        lastValidBlockHeight: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();

const SimulationResultSchema = z
  .object({
    context: ContextSchema,
    value: z
      .object({
        err: z.unknown().nullable(),
        logs: z.array(z.string()).nullable().optional(),
        unitsConsumed: z.number().int().nonnegative().nullable().optional(),
      })
      .passthrough(),
  })
  .strict();

const SignatureStatusesResultSchema = z
  .object({
    context: ContextSchema,
    value: z
      .array(
        z
          .object({
            slot: z.number().int().nonnegative(),
            err: z.unknown().nullable(),
            confirmationStatus: z.enum(['processed', 'confirmed', 'finalized']).nullable(),
          })
          .passthrough()
          .nullable(),
      )
      .length(1),
  })
  .strict();

const BlockhashValidityResultSchema = z
  .object({
    context: ContextSchema,
    value: z.boolean(),
  })
  .strict();

const AccountInfoResultSchema = z
  .object({
    context: ContextSchema,
    value: z
      .object({
        executable: z.boolean(),
        owner: z.string(),
        data: z.tuple([z.string(), z.literal('base64')]),
      })
      .passthrough()
      .nullable(),
  })
  .strict();

const MultipleAccountsResultSchema = z
  .object({
    context: ContextSchema,
    value: z
      .array(
        z
          .object({
            executable: z.boolean(),
            owner: z.string(),
            data: z.tuple([z.string(), z.literal('base64')]),
          })
          .passthrough()
          .nullable(),
      )
      .length(2),
  })
  .strict();

type RpcOptions = Readonly<{
  rpcUrl: string;
  signal?: AbortSignal;
  fetch?: typeof globalThis.fetch;
}>;

async function rpcCall(
  input: RpcOptions & { method: string; params: readonly unknown[] },
): Promise<unknown> {
  let url: URL;
  try {
    url = new URL(input.rpcUrl);
  } catch (cause) {
    throw new SolanaClientError('RPC_ERROR', 'Solana RPC URL is invalid.', cause);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SolanaClientError('RPC_ERROR', 'Solana RPC URL must use HTTP(S).');
  }
  const request = input.fetch ?? globalThis.fetch;
  let response: Response;
  try {
    response = await request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: crypto.randomUUID(),
        method: input.method,
        params: input.params,
      }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
  } catch (cause) {
    throw new SolanaClientError('RPC_ERROR', 'Solana RPC request failed.', cause);
  }
  if (!response.ok) {
    throw new SolanaClientError('RPC_ERROR', `Solana RPC returned HTTP ${response.status}.`);
  }
  let raw: unknown;
  try {
    raw = await response.json();
  } catch (cause) {
    throw new SolanaClientError('RPC_ERROR', 'Solana RPC response is not JSON.', cause);
  }
  const envelope = RpcEnvelopeSchema.safeParse(raw);
  if (!envelope.success || envelope.data.error || envelope.data.result === undefined) {
    const mapped = mapSolanaError(envelope.success ? envelope.data.error : raw);
    throw new SolanaClientError(mapped.code, mapped.message, raw);
  }
  return envelope.data.result;
}

function assertPacketBytes(bytes: Uint8Array): void {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new SolanaClientError('MALFORMED_TRANSACTION', 'Transaction bytes are empty.');
  }
  if (bytes.length > SOLANA_PACKET_DATA_SIZE) {
    throw new SolanaClientError(
      'TRANSACTION_TOO_LARGE',
      `Transaction exceeds the ${SOLANA_PACKET_DATA_SIZE}-byte packet limit.`,
    );
  }
}

export async function getFinalizedLatestBlockhash(
  input: RpcOptions,
): Promise<{ blockhash: string; lastValidBlockHeight: string; observedSlot: number }> {
  const parsed = LatestBlockhashResultSchema.parse(
    await rpcCall({
      ...input,
      method: 'getLatestBlockhash',
      params: [{ commitment: 'finalized' }],
    }),
  );
  // A blockhash is a base58-encoded 32-byte value, just like a public key.
  new PublicKey(parsed.value.blockhash);
  return {
    blockhash: parsed.value.blockhash,
    lastValidBlockHeight: String(parsed.value.lastValidBlockHeight),
    observedSlot: parsed.context.slot,
  };
}

export async function getFinalizedBlockHeight(input: RpcOptions): Promise<string> {
  const result = await rpcCall({
    ...input,
    method: 'getBlockHeight',
    params: [{ commitment: 'finalized' }],
  });
  if (!Number.isSafeInteger(result) || (result as number) < 0) {
    throw new SolanaClientError('RPC_ERROR', 'Finalized block height is invalid.');
  }
  return String(result);
}

export type FinalizedChainDomainObservation = Readonly<{
  genesisHash: string;
  programId: string;
  protocolConfigAddress: string;
  protocolConfigAdmin: string;
  protocolConfigPaused: boolean;
  protocolConfigFeeBps: number;
  protocolConfigUsdcMint: string;
  protocolConfigGenesisHash: string;
  protocolConfigAllowedTokenPrograms: readonly string[];
  protocolConfigMaxGiveNfts: number;
  protocolConfigBump: number;
  observedSlot: number;
}>;

/**
 * Observes the actual chain, executable settlement program, and its on-chain
 * ProtocolConfig at finalized commitment. A side-panel supplied domain is never
 * sufficient for a wallet or RPC side effect.
 */
export async function getFinalizedChainDomainObservation(
  input: RpcOptions & { programId: string },
): Promise<FinalizedChainDomainObservation> {
  const programId = new PublicKey(input.programId);
  const protocolConfigPda = deriveProtocolConfigPda(programId);
  const protocolConfigAddress = protocolConfigPda.address;
  const [rawGenesisHash, rawAccounts] = await Promise.all([
    rpcCall({ ...input, method: 'getGenesisHash', params: [] }),
    rpcCall({
      ...input,
      method: 'getMultipleAccounts',
      params: [
        [programId.toBase58(), protocolConfigAddress.toBase58()],
        { encoding: 'base64', commitment: 'finalized' },
      ],
    }),
  ]);
  if (typeof rawGenesisHash !== 'string') {
    throw new SolanaClientError('RPC_ERROR', 'Solana genesis hash is invalid.');
  }
  // Genesis hashes are base58 encodings of a 32-byte hash.
  try {
    decodeBase58Bytes(rawGenesisHash, 32);
  } catch (cause) {
    throw new SolanaClientError('RPC_ERROR', 'Solana genesis hash is invalid.', cause);
  }

  const parsed = MultipleAccountsResultSchema.parse(rawAccounts);
  const programAccount = parsed.value[0]!;
  const configAccount = parsed.value[1]!;
  if (
    programAccount === null ||
    !programAccount.executable ||
    programAccount.owner !== BPF_LOADER_UPGRADEABLE_PROGRAM_ID.toBase58()
  ) {
    throw new SolanaClientError(
      'DOMAIN_MISMATCH',
      'Configured settlement program is missing, not executable, or has the wrong loader owner.',
    );
  }
  if (
    configAccount === null ||
    configAccount.executable ||
    configAccount.owner !== input.programId
  ) {
    throw new SolanaClientError(
      'DOMAIN_MISMATCH',
      'Finalized ProtocolConfig account is missing or has the wrong owner.',
    );
  }
  const configBytes = base64ToBytes(configAccount.data[0]);
  // Anchor discriminator + the fixed-width V1 ProtocolConfig fields.
  if (configBytes.length !== 175) {
    throw new SolanaClientError('DOMAIN_MISMATCH', 'ProtocolConfig account size is invalid.');
  }
  const discriminator = (await sha256(new TextEncoder().encode('account:ProtocolConfig'))).subarray(
    0,
    8,
  );
  if (!bytesEqual(configBytes.subarray(0, 8), discriminator)) {
    throw new SolanaClientError(
      'DOMAIN_MISMATCH',
      'ProtocolConfig account discriminator is invalid.',
    );
  }
  const protocolConfigAdmin = encodeBase58(configBytes.subarray(8, 40));
  const pausedByte = configBytes[40]!;
  if (pausedByte !== 0 && pausedByte !== 1) {
    throw new SolanaClientError('DOMAIN_MISMATCH', 'ProtocolConfig paused flag is invalid.');
  }
  const view = new DataView(configBytes.buffer, configBytes.byteOffset, configBytes.byteLength);
  const protocolConfigFeeBps = view.getUint16(41, true);
  const protocolConfigUsdcMint = encodeBase58(configBytes.subarray(43, 75));
  const protocolConfigGenesisHash = encodeBase58(configBytes.subarray(75, 107));
  const tokenProgramSlots = [
    encodeBase58(configBytes.subarray(107, 139)),
    encodeBase58(configBytes.subarray(139, 171)),
  ];
  const allowedTokenProgramCount = configBytes[171]!;
  if (allowedTokenProgramCount < 1 || allowedTokenProgramCount > tokenProgramSlots.length) {
    throw new SolanaClientError(
      'DOMAIN_MISMATCH',
      'ProtocolConfig active token-program count is invalid.',
    );
  }
  const protocolConfigMaxGiveNfts = view.getUint16(172, true);
  const protocolConfigBump = configBytes[174]!;
  if (protocolConfigBump !== protocolConfigPda.bump) {
    throw new SolanaClientError('DOMAIN_MISMATCH', 'ProtocolConfig PDA bump is invalid.');
  }
  return {
    genesisHash: rawGenesisHash,
    programId: programId.toBase58(),
    protocolConfigAddress: protocolConfigAddress.toBase58(),
    protocolConfigAdmin,
    protocolConfigPaused: pausedByte === 1,
    protocolConfigFeeBps,
    protocolConfigUsdcMint,
    protocolConfigGenesisHash,
    protocolConfigAllowedTokenPrograms: tokenProgramSlots.slice(0, allowedTokenProgramCount),
    protocolConfigMaxGiveNfts,
    protocolConfigBump,
    observedSlot: parsed.context.slot,
  };
}

export function assertBlockhashNotExpired(input: {
  currentBlockHeight: string;
  lastValidBlockHeight: string;
}): void {
  if (
    !/^(?:0|[1-9][0-9]*)$/.test(input.currentBlockHeight) ||
    !/^(?:0|[1-9][0-9]*)$/.test(input.lastValidBlockHeight)
  ) {
    throw new SolanaClientError('RPC_ERROR', 'Block height is malformed.');
  }
  if (BigInt(input.currentBlockHeight) > BigInt(input.lastValidBlockHeight)) {
    throw new SolanaClientError(
      'BLOCKHASH_EXPIRED',
      'The transaction blockhash expired before the next execution step.',
    );
  }
}

export async function simulateExactUnsignedTransaction(
  input: RpcOptions & { transaction: Uint8Array; minContextSlot?: number },
): Promise<{ observedSlot: number; unitsConsumed: number | null }> {
  assertPacketBytes(input.transaction);
  if (
    input.minContextSlot !== undefined &&
    (!Number.isSafeInteger(input.minContextSlot) || input.minContextSlot < 0)
  ) {
    throw new SolanaClientError('RPC_ERROR', 'Simulation minimum context slot is invalid.');
  }
  const parsed = SimulationResultSchema.parse(
    await rpcCall({
      ...input,
      method: 'simulateTransaction',
      params: [
        bytesToBase64(input.transaction),
        {
          encoding: 'base64',
          commitment: 'finalized',
          sigVerify: false,
          replaceRecentBlockhash: false,
          ...(input.minContextSlot === undefined ? {} : { minContextSlot: input.minContextSlot }),
        },
      ],
    }),
  );
  if (parsed.value.err !== null) {
    throw new SolanaClientError(
      'SIMULATION_FAILED',
      'The exact reviewed transaction failed simulation.',
      parsed.value.err,
    );
  }
  return {
    observedSlot: parsed.context.slot,
    unitsConsumed: parsed.value.unitsConsumed ?? null,
  };
}

export async function sendExactSignedTransaction(
  input: RpcOptions & { transaction: Uint8Array; minContextSlot?: number },
): Promise<string> {
  assertPacketBytes(input.transaction);
  if (
    input.minContextSlot !== undefined &&
    (!Number.isSafeInteger(input.minContextSlot) || input.minContextSlot < 0)
  ) {
    throw new SolanaClientError('RPC_ERROR', 'Send minimum context slot is invalid.');
  }
  const result = await rpcCall({
    ...input,
    method: 'sendTransaction',
    params: [
      bytesToBase64(input.transaction),
      {
        encoding: 'base64',
        skipPreflight: true,
        preflightCommitment: 'finalized',
        maxRetries: 0,
        ...(input.minContextSlot === undefined ? {} : { minContextSlot: input.minContextSlot }),
      },
    ],
  });
  if (typeof result !== 'string') {
    throw new SolanaClientError('RPC_ERROR', 'Solana RPC returned an invalid signature.');
  }
  try {
    decodeBase58Bytes(result, 64);
  } catch (cause) {
    throw new SolanaClientError('INVALID_SIGNATURE', 'RPC signature is invalid.', cause);
  }
  return result;
}

export type FinalizedSignatureObservation = Readonly<{
  observedBlockHeight: string;
  observedSlot: number;
  status: 'not_found' | 'processed' | 'confirmed' | 'finalized' | 'failed';
  code?: 'UNKNOWN_PROGRAM_ERROR';
}>;

export async function getFinalizedSignatureObservation(
  input: RpcOptions & {
    signature: string;
    recentBlockhash: string;
    lastValidBlockHeight: string;
  },
): Promise<FinalizedSignatureObservation> {
  try {
    decodeBase58Bytes(input.signature, 64);
  } catch (cause) {
    throw new SolanaClientError('INVALID_SIGNATURE', 'Transaction signature is invalid.', cause);
  }
  try {
    // A recent blockhash is a base58-encoded 32-byte hash.
    new PublicKey(input.recentBlockhash);
  } catch (cause) {
    throw new SolanaClientError('RPC_ERROR', 'Recent blockhash is invalid.', cause);
  }
  if (!/^(?:0|[1-9][0-9]*)$/.test(input.lastValidBlockHeight)) {
    throw new SolanaClientError('RPC_ERROR', 'Last valid block height is malformed.');
  }

  const readStatus = async () =>
    SignatureStatusesResultSchema.parse(
      await rpcCall({
        ...input,
        method: 'getSignatureStatuses',
        params: [[input.signature], { searchTransactionHistory: true }],
      }),
    );

  const classifyPresentStatus = (
    parsed: z.infer<typeof SignatureStatusesResultSchema>,
    observedBlockHeight: string,
  ): FinalizedSignatureObservation | null => {
    const status = parsed.value[0]!;
    if (status === null) return null;
    // A processed/confirmed error can still disappear in a rollback. It is
    // provisional until the exact signature reaches finalized commitment.
    if (status.err !== null && status.confirmationStatus === 'finalized') {
      return {
        observedBlockHeight,
        observedSlot: parsed.context.slot,
        status: 'failed',
        code: 'UNKNOWN_PROGRAM_ERROR',
      };
    }
    return {
      observedBlockHeight,
      observedSlot: parsed.context.slot,
      status: status.confirmationStatus ?? 'processed',
    };
  };

  const firstStatus = await readStatus();
  const observedBlockHeight = await getFinalizedBlockHeight(input);
  const present = classifyPresentStatus(firstStatus, observedBlockHeight);
  if (present !== null) return present;

  if (BigInt(observedBlockHeight) <= BigInt(input.lastValidBlockHeight)) {
    // Before expiry, absence is only a provisional observation. The
    // orchestration layer may retry only the exact same signed bytes.
    return {
      observedBlockHeight,
      observedSlot: firstStatus.context.slot,
      status: 'not_found',
    };
  }

  // Height alone is not a coherent proof that an absent signature can never
  // land: a transaction may appear between independent RPC reads. Prove that
  // the exact recent blockhash is invalid at finalized context C, then require
  // an absence observation at a context at least C before permitting rebuild.
  const validity = BlockhashValidityResultSchema.parse(
    await rpcCall({
      ...input,
      method: 'isBlockhashValid',
      params: [input.recentBlockhash, { commitment: 'finalized' }],
    }),
  );
  const finalStatus = await readStatus();
  const finalPresent = classifyPresentStatus(finalStatus, observedBlockHeight);
  if (finalPresent !== null) return finalPresent;
  if (!validity.value && finalStatus.context.slot >= validity.context.slot) {
    return {
      observedBlockHeight,
      observedSlot: finalStatus.context.slot,
      status: 'not_found',
    };
  }

  // `processed` is the orchestration's conservative pending state. It does
  // not claim that a status exists; it merely prevents unsafe resend/rebuild
  // until a coherent finalized absence proof can be obtained.
  return {
    observedBlockHeight,
    observedSlot: Math.max(finalStatus.context.slot, validity.context.slot),
    status: 'processed',
  };
}

export async function getFinalizedAddressLookupTableObservation(
  input: RpcOptions & { tableAddress: string; minContextSlot?: number },
): Promise<AddressLookupTableLifecycleObservation> {
  if (
    input.minContextSlot !== undefined &&
    (!Number.isSafeInteger(input.minContextSlot) || input.minContextSlot < 0)
  ) {
    throw new SolanaClientError('RPC_ERROR', 'ALT minimum context slot is invalid.');
  }
  const tableAddress = new PublicKey(input.tableAddress);
  const parsed = AccountInfoResultSchema.parse(
    await rpcCall({
      ...input,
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
  );
  if (parsed.value === null) {
    return createAddressLookupTableLifecycleObservation({
      account: null,
      observedSlot: parsed.context.slot,
    });
  }
  if (
    parsed.value.executable ||
    parsed.value.owner !== AddressLookupTableProgram.programId.toBase58()
  ) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Lookup-table account owner or executable flag is invalid.',
    );
  }
  let account: AddressLookupTableAccount;
  try {
    account = new AddressLookupTableAccount({
      key: tableAddress,
      state: AddressLookupTableAccount.deserialize(base64ToBytes(parsed.value.data[0])),
    });
  } catch (cause) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Lookup-table account data could not be decoded.',
      cause,
    );
  }
  return createAddressLookupTableLifecycleObservation({
    account,
    observedSlot: parsed.context.slot,
  });
}
