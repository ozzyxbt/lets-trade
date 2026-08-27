import {
  bytesToBase64,
  bytesToHex,
  decodeCanonicalOffer,
  encodeBase58,
  encodeCanonicalOffer,
  hashCanonicalOffer,
} from '@desk/domain';
import { PublicKey } from '@solana/web3.js';
import { describe, expect, it, vi } from 'vitest';

import {
  buildCreateOfferRequest,
  buildReviewedOfferSigningCommand,
  offerPublicationIdempotencyKey,
  signAndPublishReviewedOffer,
} from '../../src/features/compose/reviewed-offer-publication';

const key = (byte: number) => new PublicKey(new Uint8Array(32).fill(byte)).toBase58();
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

async function fixture() {
  const canonicalBytes = encodeCanonicalOffer({
    version: 1,
    chain: 'solana',
    clusterGenesisHash: key(1),
    programId: key(2),
    maker: key(3),
    taker: null,
    get: [{ type: 'nft', mint: key(4), tokenProgram: TOKEN_PROGRAM, amount: '1' }],
    give: [{ type: 'nft', mint: key(5), tokenProgram: TOKEN_PROGRAM, amount: '1' }],
    expiryUnix: '2000000000',
    nonce: '7',
    salt: 'ab'.repeat(32),
  });
  const offerHash = bytesToHex(await hashCanonicalOffer(decodeCanonicalOffer(canonicalBytes)));
  const lookupTable = { address: key(6), addresses: [key(7), key(8)] } as const;
  const command = buildReviewedOfferSigningCommand({
    wallet: {
      tabId: 7,
      origin: 'https://collectorcrypt.com',
      routeKey: 'https://collectorcrypt.com/assets/solana/example',
      targetMint: key(4),
      address: key(3),
      chain: 'solana:localnet',
    },
    programId: key(2),
    expectedClusterGenesisHash: key(1),
    canonicalOfferBase64: bytesToBase64(canonicalBytes),
    createPrepWorkflowId: `create:${offerHash}`,
    altWorkflowId: `alt:${offerHash.slice(0, 32)}:ready`,
    lookupTable,
  });
  return { command, offerHash, lookupTable };
}

describe('reviewed offer publication', () => {
  it('derives a stable UUID idempotency key from the signed offer hash', () => {
    const first = offerPublicationIdempotencyKey('01'.repeat(32));
    expect(first).toBe('01010101-0101-4101-8101-010101010101');
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    expect(offerPublicationIdempotencyKey('01'.repeat(32))).toBe(first);
    expect(offerPublicationIdempotencyKey('02'.repeat(32))).not.toBe(first);
    expect(() => offerPublicationIdempotencyKey('not-a-hash')).toThrow();
  });

  it('builds the exact create request with ordered sources and presentation', async () => {
    const { command, offerHash, lookupTable } = await fixture();
    const request = buildCreateOfferRequest({
      canonicalOfferBase64: command.canonicalOfferBase64,
      offerHash,
      makerSignatureBase58: encodeBase58(new Uint8Array(64).fill(9)),
      sourceAccounts: {
        giveNfts: [{ mint: key(5), tokenAccount: key(9) }],
        usdcTokenAccount: key(10),
      },
      lookupTable,
      presentation: {
        note: 'Exact offer',
        marketplace: 'collector_crypt',
        pageUrl: 'https://collectorcrypt.com/assets/solana/example',
      },
    });
    expect(request.idempotencyKey).toBe(offerPublicationIdempotencyKey(offerHash));
    expect(request.sourceAccounts.giveNfts).toEqual([{ mint: key(5), tokenAccount: key(9) }]);
    expect(request.lookupTable.addresses).toEqual([...lookupTable.addresses]);
  });

  it('performs no runtime or API side effect while either activation gate is closed', async () => {
    const { command, lookupTable } = await fixture();
    const sendRuntimeMessage = vi.fn();
    const publish = vi.fn();
    await expect(
      signAndPublishReviewedOffer({
        economicActionsEnabled: true,
        trustedTransportAvailable: false,
        command,
        sourceAccounts: { giveNfts: [{ mint: key(5), tokenAccount: key(9) }] },
        lookupTable,
        sendRuntimeMessage,
        publish,
      }),
    ).rejects.toThrow('Trusted Desk wallet transport');
    expect(sendRuntimeMessage).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('publishes only the signature and hash returned for the exact reviewed command', async () => {
    const { command, offerHash, lookupTable } = await fixture();
    const signature = encodeBase58(new Uint8Array(64).fill(9));
    const publish = vi.fn(async (request) => ({
      offerHash: request.idempotencyKey ? offerHash : '00'.repeat(32),
      status: 'open' as const,
      validity: { chain: 'valid' as const, checkedAt: '2026-08-27T00:00:00.000Z' },
      createdAt: '2026-08-27T00:00:00.000Z',
    }));
    const result = await signAndPublishReviewedOffer({
      economicActionsEnabled: true,
      trustedTransportAvailable: true,
      command,
      sourceAccounts: { giveNfts: [{ mint: key(5), tokenAccount: key(9) }] },
      lookupTable,
      sendRuntimeMessage: async () => ({
        ok: true,
        result: {
          address: key(3),
          offerHash,
          makerSignatureBase58: signature,
          authorization: 'reviewed-trusted-origin',
        },
      }),
      publish,
    });
    expect(result.response.offerHash).toBe(offerHash);
    expect(result.request.makerSignatureBase58).toBe(signature);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('rejects a substituted signer hash before publication', async () => {
    const { command, lookupTable } = await fixture();
    const publish = vi.fn();
    await expect(
      signAndPublishReviewedOffer({
        economicActionsEnabled: true,
        trustedTransportAvailable: true,
        command,
        sourceAccounts: { giveNfts: [{ mint: key(5), tokenAccount: key(9) }] },
        lookupTable,
        sendRuntimeMessage: async () => ({
          ok: true,
          result: {
            address: key(3),
            offerHash: '00'.repeat(32),
            makerSignatureBase58: encodeBase58(new Uint8Array(64).fill(9)),
            authorization: 'reviewed-trusted-origin',
          },
        }),
        publish,
      }),
    ).rejects.toThrow('differs from the reviewed offer');
    expect(publish).not.toHaveBeenCalled();
  });

  it('rejects a substituted publication lookup before any signer prompt', async () => {
    const { command, lookupTable } = await fixture();
    const sendRuntimeMessage = vi.fn();
    await expect(
      signAndPublishReviewedOffer({
        economicActionsEnabled: true,
        trustedTransportAvailable: true,
        command,
        sourceAccounts: { giveNfts: [{ mint: key(5), tokenAccount: key(9) }] },
        lookupTable: { ...lookupTable, address: key(11) },
        sendRuntimeMessage,
      }),
    ).rejects.toThrow('differs from the reviewed signer command');
    expect(sendRuntimeMessage).not.toHaveBeenCalled();
  });
});
