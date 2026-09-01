import { z } from 'zod';

import { SolanaAddressSchema } from './config.js';

export type RpcAccount = Readonly<{
  owner: string;
  executable: boolean;
  data: Uint8Array;
}>;

export type FinalizedAccountSnapshot = Readonly<{
  slot: bigint;
  accounts: readonly (RpcAccount | null)[];
}>;

export type FinalizedProgramAccountsSnapshot = Readonly<{
  slot: bigint;
  accounts: readonly Readonly<{ address: string; account: RpcAccount }>[];
}>;

export interface FinalizedRpcClient {
  getGenesisHash(): Promise<string>;
  getMultipleAccounts(
    addresses: readonly string[],
    options?: Readonly<{ minContextSlot?: bigint }>,
  ): Promise<FinalizedAccountSnapshot>;
  getProgramAccounts(
    programId: string,
    filter: Readonly<{ discriminatorBase58: string }>,
    options?: Readonly<{ minContextSlot?: bigint }>,
  ): Promise<FinalizedProgramAccountsSnapshot>;
  getBlockTime(slot: bigint): Promise<bigint | null>;
}

const EncodedAccountSchema = z
  .object({
    data: z.tuple([z.string(), z.literal('base64')]),
    executable: z.boolean(),
    owner: SolanaAddressSchema,
  })
  .passthrough();

const JsonRpcEnvelopeSchema = z
  .object({
    jsonrpc: z.literal('2.0'),
    id: z.number().int(),
    result: z.unknown().optional(),
    error: z.object({ code: z.number().int(), message: z.string() }).passthrough().optional(),
  })
  .strict();

const ContextSchema = z.object({ slot: z.number().int().nonnegative().safe() }).passthrough();

const MultipleAccountsResultSchema = z
  .object({ context: ContextSchema, value: z.array(EncodedAccountSchema.nullable()) })
  .passthrough();

const ProgramAccountsResultSchema = z
  .object({
    context: ContextSchema,
    value: z.array(
      z.object({ pubkey: SolanaAddressSchema, account: EncodedAccountSchema }).strict(),
    ),
  })
  .passthrough();

export const MAX_RPC_RESPONSE_BYTES = 32 * 1024 * 1024;

export class RpcVerificationError extends Error {
  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RpcVerificationError';
  }
}

function decodeBase64(value: string): Uint8Array {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new RpcVerificationError('RPC account data is not canonical base64');
  }
  return new Uint8Array(Buffer.from(value, 'base64'));
}

function account(value: z.infer<typeof EncodedAccountSchema>): RpcAccount {
  return { owner: value.owner, executable: value.executable, data: decodeBase64(value.data[0]) };
}

async function readBoundedResponseBody(response: Response): Promise<Uint8Array> {
  const declaredLength = response.headers.get('content-length');
  if (declaredLength !== null) {
    if (!/^[0-9]+$/.test(declaredLength)) {
      throw new RpcVerificationError('RPC response Content-Length is invalid');
    }
    if (BigInt(declaredLength) > BigInt(MAX_RPC_RESPONSE_BYTES)) {
      throw new RpcVerificationError('RPC response exceeds the body limit');
    }
  }
  if (response.body === null) throw new RpcVerificationError('RPC response body is missing');

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      const chunk = next.value;
      if (chunk.byteLength > MAX_RPC_RESPONSE_BYTES - total) {
        await reader.cancel('RPC response exceeds the body limit');
        throw new RpcVerificationError('RPC response exceeds the body limit');
      }
      chunks.push(chunk);
      total += chunk.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export class HttpFinalizedRpcClient implements FinalizedRpcClient {
  readonly #url: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  #nextId = 1;

  public constructor(
    url: string,
    options: Readonly<{ fetch?: typeof fetch; timeoutMs?: number }> = {},
  ) {
    const parsedUrl = new URL(url);
    if (parsedUrl.username.length > 0 || parsedUrl.password.length > 0) {
      throw new Error('RPC URL must not contain URL credentials');
    }
    const loopback =
      parsedUrl.hostname === 'localhost' ||
      parsedUrl.hostname === '127.0.0.1' ||
      parsedUrl.hostname === '[::1]';
    if (parsedUrl.protocol !== 'https:' && !(parsedUrl.protocol === 'http:' && loopback)) {
      throw new Error('RPC URL must use HTTPS or loopback HTTP');
    }
    this.#url = parsedUrl.toString();
    this.#fetch = options.fetch ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? 15_000;
    if (!Number.isInteger(this.#timeoutMs) || this.#timeoutMs <= 0 || this.#timeoutMs > 120_000) {
      throw new Error('RPC timeout must be an integer between 1 and 120000 milliseconds');
    }
  }

  public async getGenesisHash(): Promise<string> {
    return SolanaAddressSchema.parse(await this.#call('getGenesisHash', []));
  }

  public async getMultipleAccounts(
    addresses: readonly string[],
    options: Readonly<{ minContextSlot?: bigint }> = {},
  ): Promise<FinalizedAccountSnapshot> {
    if (addresses.length === 0 || addresses.length > 100) {
      throw new RpcVerificationError('getMultipleAccounts requires 1..100 addresses');
    }
    const result = MultipleAccountsResultSchema.parse(
      await this.#call('getMultipleAccounts', [
        [...addresses],
        {
          commitment: 'finalized',
          encoding: 'base64',
          ...(options.minContextSlot === undefined
            ? {}
            : { minContextSlot: this.#safeSlot(options.minContextSlot) }),
        },
      ]),
    );
    if (result.value.length !== addresses.length) {
      throw new RpcVerificationError('RPC returned the wrong account count');
    }
    return {
      slot: BigInt(result.context.slot),
      accounts: result.value.map((value) => (value === null ? null : account(value))),
    };
  }

  public async getProgramAccounts(
    programId: string,
    filter: Readonly<{ discriminatorBase58: string }>,
    options: Readonly<{ minContextSlot?: bigint }> = {},
  ): Promise<FinalizedProgramAccountsSnapshot> {
    SolanaAddressSchema.parse(programId);
    const result = ProgramAccountsResultSchema.parse(
      await this.#call('getProgramAccounts', [
        programId,
        {
          commitment: 'finalized',
          encoding: 'base64',
          withContext: true,
          ...(options.minContextSlot === undefined
            ? {}
            : { minContextSlot: this.#safeSlot(options.minContextSlot) }),
          filters: [{ memcmp: { offset: 0, bytes: filter.discriminatorBase58 } }],
        },
      ]),
    );
    return {
      slot: BigInt(result.context.slot),
      accounts: result.value.map((value) => ({
        address: value.pubkey,
        account: account(value.account),
      })),
    };
  }

  public async getBlockTime(slot: bigint): Promise<bigint | null> {
    const result = await this.#call('getBlockTime', [this.#safeSlot(slot)]);
    if (result === null) return null;
    return BigInt(z.number().int().safe().parse(result));
  }

  #safeSlot(slot: bigint): number {
    if (slot < 0n || slot > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new RpcVerificationError('Snapshot slot is outside the JSON-RPC safe range');
    }
    return Number(slot);
  }

  async #call(method: string, params: readonly unknown[]): Promise<unknown> {
    const id = this.#nextId;
    this.#nextId += 1;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.#timeoutMs);
    let response: Response;
    try {
      response = await this.#fetch(this.#url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: controller.signal,
        redirect: 'error',
      });
    } catch (cause) {
      clearTimeout(timeout);
      throw new RpcVerificationError(`RPC ${method} request failed`, { cause });
    }
    if (!response.ok) {
      clearTimeout(timeout);
      throw new RpcVerificationError(`RPC ${method} returned HTTP ${response.status}`);
    }
    let decoded: unknown;
    try {
      const body = await readBoundedResponseBody(response);
      decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) as unknown;
    } catch (cause) {
      clearTimeout(timeout);
      if (cause instanceof RpcVerificationError) throw cause;
      throw new RpcVerificationError(`RPC ${method} returned invalid JSON`, { cause });
    }
    clearTimeout(timeout);
    const envelope = JsonRpcEnvelopeSchema.parse(decoded);
    if (envelope.id !== id) throw new RpcVerificationError(`RPC ${method} response id mismatch`);
    if (envelope.error !== undefined) {
      throw new RpcVerificationError(`RPC ${method} failed (${envelope.error.code})`);
    }
    if (!Object.hasOwn(envelope, 'result')) {
      throw new RpcVerificationError(`RPC ${method} response omitted result`);
    }
    return envelope.result;
  }
}
