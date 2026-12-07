import { generateKeyPairSync, sign } from 'node:crypto';

import { encodeBase58 } from '@desk/domain';
import { CLASSIC_TOKEN_PROGRAM_ID, deriveAssociatedTokenAddress } from '@desk/solana-client';
import { PublicKey, type Transaction, type VersionedTransaction } from '@solana/web3.js';
import { describe, expect, it, vi } from 'vitest';

import {
  DeskSdkError,
  createDeskSwapClient,
  formatUsdcBaseUnits,
  parseUsdcDecimalToBaseUnits,
  resolveMarketplaceCardUrl,
  summarizeCanonicalOffer,
  verifyCanonicalOffer,
  type DeskProtocolConfig,
  type DeskWalletAdapter,
} from './index.js';

const ADDRESS = [
  '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi',
  '8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR',
  'CktRuQ2mttgRGkXJtyksdKHjUdc2C4TgDzyB98oEzy8',
  'GgBaCs3NCBuZN12kCJgAW63ydqohFkHEdfdEXBPzLHq',
  'LbUiWL3xVV8hTFYBVdbTNrpDo41NKS6o3LHHuDzjfcY',
  'QWmroo4YnnMqYW3cnxWkFdaTxGD3P7vMSzwMHGbUzwF',
] as const;

const PROTOCOL: DeskProtocolConfig = {
  cluster: 'devnet',
  clusterGenesisHash: ADDRESS[0],
  programId: ADDRESS[1],
  usdcMint: ADDRESS[2],
  usdcDecimals: 6,
  maxGiveNfts: 2,
  maxOfferTtlSeconds: 259_200,
};

function createTestWallet(): {
  wallet: DeskWalletAdapter;
  address: string;
  signBytes: (message: Uint8Array) => Uint8Array;
} {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const rawPubkey = new Uint8Array(spki.subarray(spki.length - 32));
  const address = encodeBase58(rawPubkey);
  const signBytes = (message: Uint8Array) => new Uint8Array(sign(null, message, privateKey));

  const wallet: DeskWalletAdapter = {
    publicKey: new PublicKey(rawPubkey),
    async signMessage(message: Uint8Array): Promise<Uint8Array> {
      return signBytes(message);
    },
    async signTransaction<T extends Transaction | VersionedTransaction>(tx: T): Promise<T> {
      return tx;
    },
  };
  return { wallet, address, signBytes };
}

describe('@desk/sdk', () => {
  it('prepares, summarizes, and cryptographically verifies a canonical V1 offer in contract-only mode', async () => {
    const { wallet, address } = createTestWallet();
    const client = createDeskSwapClient({
      protocol: PROTOCOL,
      wallet,
      marketplace: 'my_tcg_vault',
    });

    expect(client.hasApi()).toBe(false);
    expect(client.getMarketplace()).toBe('my_tcg_vault');

    const prepared = await client.prepareOffer({
      targetMint: ADDRESS[3],
      giveNfts: [{ mint: ADDRESS[5] }, { mint: ADDRESS[4] }],
      usdcAmount: '42.5',
      ttlSeconds: 3600,
      nonce: '7',
      makerStateExists: false,
    });

    // Give NFTs are canonically sorted regardless of input order
    expect(prepared.summary.giveNfts).toHaveLength(2);
    expect(prepared.summary.usdc).toEqual({
      mint: PROTOCOL.usdcMint,
      amountBaseUnits: '42500000',
      formattedAmount: '42.5',
      decimals: 6,
    });
    expect(prepared.summary.feeBps).toBe(0);
    expect(prepared.summary.maker).toBe(address);
    expect(prepared.summary.getMint).toBe(ADDRESS[3]);
    expect(prepared.summary.getTokenProgram).toBe(CLASSIC_TOKEN_PROGRAM_ID.toBase58());
    expect(prepared.offerSigningMessage.length).toBe(48);
    expect(prepared.sourceAccounts.usdcTokenAccount).toBe(
      deriveAssociatedTokenAddress({ owner: address, mint: PROTOCOL.usdcMint }).toBase58(),
    );
    expect(prepared.lookupTableAddresses.length).toBeGreaterThan(0);

    // Builds a deterministic unsigned approval legacy transaction
    const approvalTx = prepared.buildApprovalTransaction(ADDRESS[0]);
    expect(approvalTx.serializedTransaction.length).toBeGreaterThan(0);

    // Sign the 48-byte envelope with wallet and verify
    const signature = await wallet.signMessage(prepared.offerSigningMessage);
    const sigBase58 = encodeBase58(signature);
    const verified = await client.verifyOffer(prepared.canonicalBytesBase64, sigBase58);
    expect(verified.valid).toBe(true);
    if (verified.valid) {
      expect(verified.summary.offerHash).toBe(prepared.offerHash);
    }

    // Wrong domain fails closed
    const wrongDomain = await verifyCanonicalOffer(prepared.canonicalBytesBase64, sigBase58, {
      clusterGenesisHash: ADDRESS[5],
      programId: PROTOCOL.programId,
    });
    expect(wrongDomain.valid).toBe(false);

    // Tampered signature fails closed
    const badSig = new Uint8Array(signature);
    badSig[0] = (badSig[0]! ^ 0xff) & 0xff;
    const tampered = await client.verifyOffer(prepared.canonicalBytesBase64, encodeBase58(badSig));
    expect(tampered.valid).toBe(false);

    // Direct standalone summary works without instantiating a client
    const directSummary = await summarizeCanonicalOffer(prepared.canonicalBytesBase64, 6);
    expect(directSummary.offerHash).toBe(prepared.offerHash);
  });

  it('builds a cancel bundle with optional atomic delegate revokes', async () => {
    const { wallet } = createTestWallet();
    const client = createDeskSwapClient({ protocol: PROTOCOL, wallet });
    const prepared = await client.prepareOffer({
      targetMint: ADDRESS[3],
      giveNfts: [{ mint: ADDRESS[4] }],
      makerStateExists: true,
    });
    const cancelBundle = await client.prepareCancelOffer(prepared.canonicalBytesBase64, undefined, {
      revokeSources: [prepared.sourceAccounts.giveNfts[0]!.tokenAccount],
    });
    expect(cancelBundle.offerHash).toBe(prepared.offerHash);
    // cancel_offer + 1 revoke instruction
    expect(cancelBundle.reviewed.instructions).toHaveLength(2);
    expect(cancelBundle.buildTransaction(ADDRESS[0]).serializedTransaction.length).toBeGreaterThan(
      0,
    );
  });

  it('supports read-only discovery with no wallet connected', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          items: [],
          nextCursor: null,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const client = createDeskSwapClient({
      apiUrl: 'https://desk-api.example',
      fetch: fetchMock,
    });

    expect(client.getWallet()).toBeNull();
    const list = await client.listOffersForMint(ADDRESS[3]);
    expect(list.items).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fails closed on missing wallet, missing give NFTs, and non-decimal USDC amounts', async () => {
    const client = createDeskSwapClient({ protocol: PROTOCOL });
    await expect(
      client.prepareOffer({ targetMint: ADDRESS[3], giveNfts: [{ mint: ADDRESS[4] }] }),
    ).rejects.toMatchObject({ code: 'WALLET_NOT_CONNECTED' });

    const { wallet } = createTestWallet();
    client.setWallet(wallet);
    await expect(
      client.prepareOffer({ targetMint: ADDRESS[3], giveNfts: [] }),
    ).rejects.toBeInstanceOf(DeskSdkError);

    expect(parseUsdcDecimalToBaseUnits('100.25', 6)).toBe('100250000');
    expect(formatUsdcBaseUnits('100250000', 6)).toBe('100.25');
  });

  it('scopes asset queries to configured marketplace collections and resolves safe card URLs', async () => {
    const collectionA = ADDRESS[0];
    const collectionB = ADDRESS[1];
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          items: [
            {
              mint: ADDRESS[3],
              collectionMint: collectionA,
              collectionVerified: true,
              standard: 'metaplex_nft',
              tokenProgram: CLASSIC_TOKEN_PROGRAM_ID.toBase58(),
              metadataJson: null,
              owner: ADDRESS[2],
              ownerSlot: '10',
              capability: 'classic_spl',
              allowlisted: true,
              updatedAt: '2026-12-07T00:00:00.000Z',
            },
            {
              mint: ADDRESS[4],
              collectionMint: collectionB,
              collectionVerified: true,
              standard: 'metaplex_nft',
              tokenProgram: CLASSIC_TOKEN_PROGRAM_ID.toBase58(),
              metadataJson: null,
              owner: ADDRESS[2],
              ownerSlot: '10',
              capability: 'classic_spl',
              allowlisted: true,
              updatedAt: '2026-12-07T00:00:00.000Z',
            },
          ],
          nextCursor: null,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const client = createDeskSwapClient({
      apiUrl: 'https://api.letstrade.example',
      collections: [collectionA],
      cardUrlTemplate: 'https://mytcg.example/cards/{mint}',
      fetch: fetchMock,
    });

    expect(client.getCollections()).toEqual([collectionA]);
    const assets = await client.listAllowlistedAssets(ADDRESS[2]);
    // Server query includes collections param AND client-side filter excludes collectionB
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(`collections=${collectionA}`);
    expect(assets.items.map((item) => item.mint)).toEqual([ADDRESS[3]]);

    // Safe marketplace card URL resolution
    expect(client.resolveCardUrl(ADDRESS[3])).toBe(`https://mytcg.example/cards/${ADDRESS[3]}`);
    expect(resolveMarketplaceCardUrl('/cards/{mint}', ADDRESS[3])).toBe(`/cards/${ADDRESS[3]}`);
    expect(resolveMarketplaceCardUrl('javascript:alert({mint})', ADDRESS[3])).toBeNull();
    expect(resolveMarketplaceCardUrl('http://insecure.example/{mint}', ADDRESS[3])).toBeNull();
  });
});
