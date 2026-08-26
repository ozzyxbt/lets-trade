import {
  bytesToBase64,
  decodeBase58Bytes,
  encodeCanonicalOffer,
  hashCanonicalOffer,
  type CanonicalOffer,
} from '@desk/domain';
import {
  ALLOWLIST_CAPABILITIES,
  AllowlistKind,
  BPF_LOADER_UPGRADEABLE_PROGRAM_ID,
  CLASSIC_TOKEN_PROGRAM_ID,
  deriveAssociatedTokenAddress,
  deriveAllowlistEntryPda,
  deriveCancelReceiptPda,
  deriveFillReceiptPda,
  deriveMakerStatePda,
  deriveMetadataPda,
  deriveProtocolConfigPda,
  deriveSettlementAuthorityPda,
} from '@desk/solana-client';
import { PublicKey } from '@solana/web3.js';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import {
  loadFinalizedAcceptState,
  loadFinalizedCancelState,
  loadFinalizedComposerState,
  loadFinalizedMakerOfferReadiness,
  FinalizedPreflightError,
} from '../../src/features/compose/finalized-preflight';
import type { ProtocolConfigResponse } from '../../src/lib/api';

const key = (byte: number) => new PublicKey(new Uint8Array(32).fill(byte)).toBase58();
const PROGRAM = key(2);
const MAKER = key(3);
const TARGET = key(4);
const GIVE = key(6);
const ACCEPTOR = key(7);
const USDC = key(10);
const SOURCE = key(20);
const TARGET_SOURCE = key(21);
const COLLECTION = key(42);
const SYSTEM = '11111111111111111111111111111111';
const TOKEN = CLASSIC_TOKEN_PROGRAM_ID.toBase58();
const METADATA = 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s';

const config: ProtocolConfigResponse = {
  chain: 'solana',
  cluster: 'localnet',
  clusterGenesisHash: key(1),
  programId: PROGRAM,
  usdcMint: USDC,
  allowedTokenPrograms: [TOKEN],
  maxGiveNfts: 2,
  maxOfferTtlSeconds: 604_800,
  feeBps: 0,
  commitment: 'finalized',
  finality: 'finalized',
};

function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const output = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

function u16(value: number): Uint8Array {
  const bytes = new Uint8Array(2);
  new DataView(bytes.buffer).setUint16(0, value, true);
  return bytes;
}

function u32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
}

function u64(value: bigint): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value, true);
  return bytes;
}

function address(value: string): Uint8Array {
  return decodeBase58Bytes(value, 32);
}

function discriminator(name: string): Uint8Array {
  return createHash('sha256').update(`account:${name}`).digest().subarray(0, 8);
}

function raw(owner: string, data: Uint8Array, executable = false) {
  return { executable, owner, data: [bytesToBase64(data), 'base64'] as const };
}

function protocolConfigBytes(paused = false): Uint8Array {
  const pda = deriveProtocolConfigPda(PROGRAM);
  return concat(
    discriminator('ProtocolConfig'),
    address(key(90)),
    Uint8Array.of(paused ? 1 : 0),
    u16(0),
    address(USDC),
    address(config.clusterGenesisHash),
    address(TOKEN),
    address(SYSTEM),
    Uint8Array.of(1),
    u16(config.maxGiveNfts),
    Uint8Array.of(pda.bump),
  );
}

function makerStateBytes(minNonce = 0n): Uint8Array {
  const pda = deriveMakerStatePda(PROGRAM, MAKER);
  return concat(
    discriminator('MakerState'),
    address(MAKER),
    u64(minNonce),
    Uint8Array.of(pda.bump),
  );
}

function allowlistBytes(kind: AllowlistKind, allowlistKey: string): Uint8Array {
  const pda = deriveAllowlistEntryPda(PROGRAM, kind, allowlistKey);
  return concat(
    discriminator('AllowlistEntry'),
    Uint8Array.of(kind),
    address(allowlistKey),
    Uint8Array.of(1),
    u16(ALLOWLIST_CAPABILITIES.classicSplSettlement),
    address(key(91)),
    Uint8Array.of(pda.bump),
  );
}

function metadataBytes(mint: string): Uint8Array {
  const name = new TextEncoder().encode('Test card');
  return concat(
    Uint8Array.of(4),
    address(key(92)),
    address(mint),
    u32(name.length),
    name,
    u32(0),
    u32(0),
    u16(0),
    Uint8Array.of(0),
    Uint8Array.of(0),
    Uint8Array.of(1),
    Uint8Array.of(0),
    Uint8Array.of(1, 0),
    Uint8Array.of(1, 1),
    address(COLLECTION),
  );
}

function mintBytes(supply = 1n, decimals = 0): Uint8Array {
  const bytes = new Uint8Array(82);
  new DataView(bytes.buffer).setBigUint64(36, supply, true);
  bytes[44] = decimals;
  bytes[45] = 1;
  return bytes;
}

function tokenAccountBytes(input: {
  mint: string;
  owner: string;
  amount?: bigint;
  delegate?: string;
  delegatedAmount?: bigint;
  state?: number;
}): Uint8Array {
  const bytes = new Uint8Array(165);
  bytes.set(address(input.mint), 0);
  bytes.set(address(input.owner), 32);
  new DataView(bytes.buffer).setBigUint64(64, input.amount ?? 1n, true);
  if (input.delegate) {
    new DataView(bytes.buffer).setUint32(72, 1, true);
    bytes.set(address(input.delegate), 76);
  }
  bytes[108] = input.state ?? 1;
  new DataView(bytes.buffer).setBigUint64(121, input.delegatedAmount ?? 0n, true);
  return bytes;
}

type FixtureOptions = Readonly<{
  directGive?: boolean;
  makerState?: boolean;
  delegateGive?: boolean;
  giveOwner?: string;
  giveAmount?: bigint;
  fillReceipt?: 'program' | 'system-empty';
  paused?: boolean;
  programOwner?: string;
  frozenDestination?: 'target' | 'give';
}>;

async function rpcFixture(options: FixtureOptions = {}): Promise<typeof fetch> {
  const accounts = new Map<string, ReturnType<typeof raw> | null>();
  accounts.set(
    PROGRAM,
    raw(
      options.programOwner ?? BPF_LOADER_UPGRADEABLE_PROGRAM_ID.toBase58(),
      new Uint8Array(),
      true,
    ),
  );
  accounts.set(
    deriveProtocolConfigPda(PROGRAM).address.toBase58(),
    raw(PROGRAM, protocolConfigBytes(options.paused)),
  );
  accounts.set(
    deriveMakerStatePda(PROGRAM, MAKER).address.toBase58(),
    options.makerState ? raw(PROGRAM, makerStateBytes()) : null,
  );
  for (const mint of [TARGET, GIVE]) {
    accounts.set(mint, raw(TOKEN, mintBytes()));
    accounts.set(deriveMetadataPda(mint).address.toBase58(), raw(METADATA, metadataBytes(mint)));
    accounts.set(
      deriveAllowlistEntryPda(
        PROGRAM,
        AllowlistKind.VerifiedCollection,
        COLLECTION,
      ).address.toBase58(),
      raw(PROGRAM, allowlistBytes(AllowlistKind.VerifiedCollection, COLLECTION)),
    );
  }
  accounts.set(
    deriveAllowlistEntryPda(PROGRAM, AllowlistKind.Mint, TARGET).address.toBase58(),
    raw(PROGRAM, allowlistBytes(AllowlistKind.Mint, TARGET)),
  );
  accounts.set(
    deriveAllowlistEntryPda(PROGRAM, AllowlistKind.Mint, GIVE).address.toBase58(),
    options.directGive === false ? null : raw(PROGRAM, allowlistBytes(AllowlistKind.Mint, GIVE)),
  );
  const settlementAuthority = deriveSettlementAuthorityPda(PROGRAM).address.toBase58();
  accounts.set(
    SOURCE,
    raw(
      TOKEN,
      tokenAccountBytes({
        mint: GIVE,
        owner: options.giveOwner ?? MAKER,
        amount: options.giveAmount ?? 1n,
        ...(options.delegateGive ? { delegate: settlementAuthority, delegatedAmount: 1n } : {}),
      }),
    ),
  );
  accounts.set(TARGET_SOURCE, raw(TOKEN, tokenAccountBytes({ mint: TARGET, owner: ACCEPTOR })));
  if (options.frozenDestination === 'target') {
    accounts.set(
      deriveAssociatedTokenAddress({ owner: MAKER, mint: TARGET }).toBase58(),
      raw(TOKEN, tokenAccountBytes({ mint: TARGET, owner: MAKER, amount: 0n, state: 2 })),
    );
  }
  if (options.frozenDestination === 'give') {
    accounts.set(
      deriveAssociatedTokenAddress({ owner: ACCEPTOR, mint: GIVE }).toBase58(),
      raw(TOKEN, tokenAccountBytes({ mint: GIVE, owner: ACCEPTOR, amount: 0n, state: 2 })),
    );
  }

  const canonicalBytes = encodeCanonicalOffer({
    version: 1,
    chain: 'solana',
    clusterGenesisHash: config.clusterGenesisHash,
    programId: PROGRAM,
    maker: MAKER,
    taker: null,
    get: [{ type: 'nft', mint: TARGET, tokenProgram: TOKEN, amount: '1' }],
    give: [{ type: 'nft', mint: GIVE, tokenProgram: TOKEN, amount: '1' }],
    expiryUnix: '3000',
    nonce: '0',
    salt: 'ab'.repeat(32),
  });
  const offerHash = await hashCanonicalOffer({
    version: 1,
    chain: 'solana',
    clusterGenesisHash: config.clusterGenesisHash,
    programId: PROGRAM,
    maker: MAKER,
    taker: null,
    get: [{ type: 'nft', mint: TARGET, tokenProgram: TOKEN, amount: '1' }],
    give: [{ type: 'nft', mint: GIVE, tokenProgram: TOKEN, amount: '1' }],
    expiryUnix: '3000',
    nonce: '0',
    salt: 'ab'.repeat(32),
  });
  void canonicalBytes;
  const fill = deriveFillReceiptPda(PROGRAM, offerHash).address.toBase58();
  const cancel = deriveCancelReceiptPda(PROGRAM, MAKER, offerHash).address.toBase58();
  accounts.set(
    fill,
    options.fillReceipt === 'program'
      ? raw(PROGRAM, Uint8Array.of(1))
      : options.fillReceipt === 'system-empty'
        ? raw(SYSTEM, new Uint8Array())
        : null,
  );
  accounts.set(cancel, null);

  return vi.fn<typeof fetch>(async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as {
      method: string;
      params: unknown[];
    };
    let result: unknown;
    if (request.method === 'getGenesisHash') {
      result = config.clusterGenesisHash;
    } else if (request.method === 'getTokenAccountsByOwner') {
      const owner = request.params[0];
      const entries = [
        { pubkey: SOURCE, mint: GIVE, owner: MAKER },
        { pubkey: TARGET_SOURCE, mint: TARGET, owner: ACCEPTOR },
      ];
      result = {
        context: { slot: 99 },
        value: entries
          .filter((entry) => entry.owner === owner)
          .map((entry) => ({
            pubkey: entry.pubkey,
            account: {
              executable: false,
              owner: TOKEN,
              data: {
                program: 'spl-token',
                parsed: {
                  type: 'account',
                  info: {
                    mint: entry.mint,
                    owner: entry.owner,
                    state: 'initialized',
                    tokenAmount: { amount: '1', decimals: 0 },
                  },
                },
              },
            },
          })),
      };
    } else if (request.method === 'getMultipleAccounts') {
      const requested = request.params[0] as string[];
      result = {
        context: { slot: 101 },
        value: requested.map((address) => accounts.get(address) ?? null),
      };
    } else if (request.method === 'getSlot') {
      result = 102;
    } else if (request.method === 'getBlockTime') {
      if (request.params[0] !== 101) {
        throw new Error(`Block time requested for unchecked slot ${String(request.params[0])}`);
      }
      result = 2_000;
    } else {
      throw new Error(`Unexpected RPC method ${request.method}`);
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', result }), {
      headers: { 'content-type': 'application/json' },
    });
  });
}

function offer(): CanonicalOffer {
  return {
    version: 1,
    chain: 'solana',
    clusterGenesisHash: config.clusterGenesisHash,
    programId: PROGRAM,
    maker: MAKER,
    taker: null,
    get: [{ type: 'nft', mint: TARGET, tokenProgram: TOKEN, amount: '1' }],
    give: [{ type: 'nft', mint: GIVE, tokenProgram: TOKEN, amount: '1' }],
    expiryUnix: '3000',
    nonce: '0',
    salt: 'ab'.repeat(32),
  };
}

describe('finalized composer chain discovery', () => {
  it('derives exact source and prefers an active direct-mint allowlist', async () => {
    const fetch = await rpcFixture();
    const state = await loadFinalizedComposerState({
      rpcUrl: 'http://127.0.0.1:8899',
      config,
      maker: MAKER,
      targetMint: TARGET,
      giveMints: [GIVE],
      fetch,
    });
    expect(state.checkedSlot).toBe(101);
    expect(state.chainUnix).toBe(2_000n);
    expect(state.giveNfts).toEqual([
      {
        mint: GIVE,
        source: SOURCE,
        allowlist: { kind: AllowlistKind.Mint, key: GIVE },
      },
    ]);
    expect(state.targetAllowlist).toEqual({ kind: AllowlistKind.Mint, key: TARGET });
    expect(state.makerStateExists).toBe(false);
  });

  it('falls back only to the metadata-verified collection allowlist', async () => {
    const state = await loadFinalizedComposerState({
      rpcUrl: 'http://127.0.0.1:8899',
      config,
      maker: MAKER,
      targetMint: TARGET,
      giveMints: [GIVE],
      fetch: await rpcFixture({ directGive: false }),
    });
    expect(state.giveNfts[0]?.allowlist).toEqual({
      kind: AllowlistKind.VerifiedCollection,
      key: COLLECTION,
    });
  });

  it('rejects an executable settlement program owned by the wrong loader', async () => {
    await expect(
      loadFinalizedComposerState({
        rpcUrl: 'http://127.0.0.1:8899',
        config,
        maker: MAKER,
        targetMint: TARGET,
        giveMints: [GIVE],
        fetch: await rpcFixture({ programOwner: key(93) }),
      }),
    ).rejects.toEqual(
      expect.objectContaining<Partial<FinalizedPreflightError>>({
        code: 'PROTOCOL_CONFIG_MISMATCH',
      }),
    );
  });
});

describe('finalized accept chain discovery', () => {
  it('requires the maker delegate and accepts only absent/claimable receipts', async () => {
    const state = await loadFinalizedAcceptState({
      rpcUrl: 'http://127.0.0.1:8899',
      config,
      offer: offer(),
      acceptor: ACCEPTOR,
      makerSources: { giveNfts: [{ mint: GIVE, tokenAccount: SOURCE }] },
      fetch: await rpcFixture({
        makerState: true,
        delegateGive: true,
        fillReceipt: 'system-empty',
      }),
    });
    expect(state.targetSource).toBe(TARGET_SOURCE);
    expect(state.giveNfts[0]?.source).toBe(SOURCE);
  });

  it('fails closed when delegation disappeared or a fill receipt exists', async () => {
    await expect(
      loadFinalizedAcceptState({
        rpcUrl: 'http://127.0.0.1:8899',
        config,
        offer: offer(),
        acceptor: ACCEPTOR,
        makerSources: { giveNfts: [{ mint: GIVE, tokenAccount: SOURCE }] },
        fetch: await rpcFixture({ makerState: true }),
      }),
    ).rejects.toEqual(
      expect.objectContaining<Partial<FinalizedPreflightError>>({
        code: 'SOURCE_DELEGATE_MISSING',
      }),
    );
    await expect(
      loadFinalizedAcceptState({
        rpcUrl: 'http://127.0.0.1:8899',
        config,
        offer: offer(),
        acceptor: ACCEPTOR,
        makerSources: { giveNfts: [{ mint: GIVE, tokenAccount: SOURCE }] },
        fetch: await rpcFixture({ makerState: true, delegateGive: true, fillReceipt: 'program' }),
      }),
    ).rejects.toEqual(
      expect.objectContaining<Partial<FinalizedPreflightError>>({ code: 'OFFER_UNAVAILABLE' }),
    );
  });

  it.each(['target', 'give'] as const)(
    'rejects a frozen existing %s destination ATA in the coherent finalized snapshot',
    async (frozenDestination) => {
      await expect(
        loadFinalizedAcceptState({
          rpcUrl: 'http://127.0.0.1:8899',
          config,
          offer: offer(),
          acceptor: ACCEPTOR,
          makerSources: { giveNfts: [{ mint: GIVE, tokenAccount: SOURCE }] },
          fetch: await rpcFixture({
            makerState: true,
            delegateGive: true,
            frozenDestination,
          }),
        }),
      ).rejects.toEqual(
        expect.objectContaining<Partial<FinalizedPreflightError>>({
          code: 'SOURCE_ACCOUNT_INVALID',
        }),
      );
    },
  );
});

describe('finalized maker offer-sign readiness', () => {
  it('requires exact live post-approval sources without discovering a taker target source', async () => {
    const fetch = await rpcFixture({ makerState: true, delegateGive: true });
    await expect(
      loadFinalizedMakerOfferReadiness({
        rpcUrl: 'http://127.0.0.1:8899',
        config,
        offer: offer(),
        makerSources: { giveNfts: [{ mint: GIVE, tokenAccount: SOURCE }] },
        fetch,
      }),
    ).resolves.toMatchObject({
      checkedSlot: 101,
      giveNfts: [{ mint: GIVE, source: SOURCE }],
    });
    expect(fetch).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ body: expect.stringContaining('getTokenAccountsByOwner') }),
    );
  });

  it("rejects a state snapshot older than the caller's finalized domain slot", async () => {
    await expect(
      loadFinalizedMakerOfferReadiness({
        rpcUrl: 'http://127.0.0.1:8899',
        config,
        offer: offer(),
        makerSources: { giveNfts: [{ mint: GIVE, tokenAccount: SOURCE }] },
        minContextSlot: 102,
        fetch: await rpcFixture({ makerState: true, delegateGive: true }),
      }),
    ).rejects.toEqual(
      expect.objectContaining<Partial<FinalizedPreflightError>>({ code: 'RPC_ERROR' }),
    );
  });

  it.each([
    ['delegate', { makerState: true }],
    ['owner', { makerState: true, delegateGive: true, giveOwner: ACCEPTOR }],
    ['balance', { makerState: true, delegateGive: true, giveAmount: 0n }],
  ] as const)('rejects changed maker %s before offer signing', async (_label, options) => {
    await expect(
      loadFinalizedMakerOfferReadiness({
        rpcUrl: 'http://127.0.0.1:8899',
        config,
        offer: offer(),
        makerSources: { giveNfts: [{ mint: GIVE, tokenAccount: SOURCE }] },
        fetch: await rpcFixture(options),
      }),
    ).rejects.toBeInstanceOf(FinalizedPreflightError);
  });
});

describe('finalized cancel chain discovery', () => {
  it('permits the maker to create a cancel receipt while settlement is paused', async () => {
    await expect(
      loadFinalizedCancelState({
        rpcUrl: 'http://127.0.0.1:8899',
        config,
        offer: offer(),
        maker: MAKER,
        fetch: await rpcFixture({ paused: true }),
      }),
    ).resolves.toEqual({ checkedSlot: 101 });
  });

  it('rejects a cancel/receipt snapshot older than the required finalized slot', async () => {
    await expect(
      loadFinalizedCancelState({
        rpcUrl: 'http://127.0.0.1:8899',
        config,
        offer: offer(),
        maker: MAKER,
        minContextSlot: 102,
        fetch: await rpcFixture(),
      }),
    ).rejects.toEqual(
      expect.objectContaining<Partial<FinalizedPreflightError>>({ code: 'RPC_ERROR' }),
    );
  });

  it('rejects a cancel snapshot whose executable program has the wrong loader owner', async () => {
    await expect(
      loadFinalizedCancelState({
        rpcUrl: 'http://127.0.0.1:8899',
        config,
        offer: offer(),
        maker: MAKER,
        fetch: await rpcFixture({ programOwner: key(93) }),
      }),
    ).rejects.toEqual(
      expect.objectContaining<Partial<FinalizedPreflightError>>({
        code: 'PROTOCOL_CONFIG_MISMATCH',
      }),
    );
  });
});
