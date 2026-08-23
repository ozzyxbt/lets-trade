import {
  base64ToBytes,
  bytesToHex,
  decodeBase58Bytes,
  decodeCanonicalOffer,
  isExpiredAt,
  sha256,
  type CanonicalOffer,
} from '@desk/domain';
import { createOfferSignatureEnvelope } from '@desk/solana-client';

import type { OfferDetailResponse, OfferListItem, ProtocolConfigResponse } from '../../lib/api';

export type OfferLifecycle =
  | 'open'
  | 'stale'
  | 'expired'
  | 'cancelled'
  | 'confirming'
  | 'settled'
  | 'unavailable';

export type OfferPresentation = Readonly<{
  lifecycle: OfferLifecycle;
  reason: string;
  canReview: boolean;
}>;

export class OfferReviewError extends Error {
  public constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'OfferReviewError';
  }
}

function fail(code: string, message: string): never {
  throw new OfferReviewError(code, message);
}

export function presentOffer(
  offer: OfferListItem,
  expectedMint: string,
  nowUnix: bigint,
): OfferPresentation {
  if (offer.get.asset.mint !== expectedMint) {
    return {
      lifecycle: 'unavailable',
      reason: 'The service returned an offer for a different mint.',
      canReview: false,
    };
  }
  if (offer.status === 'settled') {
    return { lifecycle: 'settled', reason: 'Settled onchain.', canReview: false };
  }
  if (offer.status === 'cancelled') {
    return { lifecycle: 'cancelled', reason: 'Cancelled onchain.', canReview: false };
  }
  if (offer.status === 'fill_pending' || offer.status === 'accepted') {
    return {
      lifecycle: 'confirming',
      reason: 'A settlement attempt is confirming or indexing.',
      canReview: false,
    };
  }
  if (offer.status === 'expired' || isExpiredAt(offer.expiry, nowUnix)) {
    return {
      lifecycle: 'expired',
      reason: 'Expired. The onchain clock remains authoritative.',
      canReview: false,
    };
  }
  if (offer.status === 'stale' || offer.validity.state === 'invalid') {
    return {
      lifecycle: 'stale',
      reason: offer.validity.reason ?? 'Fresh ownership, balance, or delegation checks failed.',
      canReview: false,
    };
  }
  if (offer.status !== 'open') {
    return {
      lifecycle: 'unavailable',
      reason: `Offer status ${offer.status} is not actionable.`,
      canReview: false,
    };
  }
  return {
    lifecycle: 'open',
    reason: 'Fresh owner and onchain preflight are still required.',
    canReview: true,
  };
}

/**
 * Advisory values are intentionally absent in V1 API responses. Eligible
 * offers therefore rank only by freshness, with a stable hash tie-breaker.
 */
export function rankReviewableOffers(
  offers: readonly OfferListItem[],
  expectedMint: string,
  nowUnix: bigint,
): OfferListItem[] {
  return offers
    .filter((offer) => presentOffer(offer, expectedMint, nowUnix).canReview)
    .sort((left, right) => {
      const freshness = Date.parse(right.createdAt) - Date.parse(left.createdAt);
      return freshness === 0 ? left.offerHash.localeCompare(right.offerHash) : freshness;
    });
}

function canonicalGiveKey(leg: CanonicalOffer['give'][number]): string {
  return leg.type === 'nft'
    ? `nft:${leg.mint}:${leg.tokenProgram}`
    : `spl_token:${leg.mint}:${leg.amountBaseUnits}`;
}

function apiGiveKey(leg: OfferDetailResponse['give'][number]): string {
  return leg.type === 'nft'
    ? `nft:${leg.asset.mint}:${leg.asset.tokenProgram}`
    : `spl_token:${leg.mint}:${leg.amount}`;
}

function assertSameGive(detail: OfferDetailResponse, canonical: CanonicalOffer): void {
  const fromApi = detail.give.map(apiGiveKey).sort();
  const signed = canonical.give.map(canonicalGiveKey).sort();
  if (fromApi.length !== signed.length || fromApi.some((value, index) => value !== signed[index])) {
    fail('PRESENTATION_MISMATCH', 'Displayed give assets do not match the signed offer.');
  }
}

function ownedBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
}

async function verifyEd25519(input: {
  publicKey: Uint8Array;
  signature: Uint8Array;
  message: Uint8Array;
}): Promise<boolean> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle)
    fail('CRYPTO_UNAVAILABLE', 'Web Crypto is unavailable; the offer cannot be reviewed.');
  try {
    const key = await subtle.importKey(
      'raw',
      ownedBuffer(input.publicKey),
      { name: 'Ed25519' },
      false,
      ['verify'],
    );
    return await subtle.verify(
      { name: 'Ed25519' },
      key,
      ownedBuffer(input.signature),
      ownedBuffer(input.message),
    );
  } catch {
    fail(
      'CRYPTO_UNAVAILABLE',
      'This browser could not verify the maker Ed25519 signature; signing remains disabled.',
    );
  }
}

export type VerifiedOfferReview = Readonly<{
  detail: OfferDetailResponse;
  canonical: CanonicalOffer;
  canonicalBytes: Uint8Array;
  makerSignature: Uint8Array;
  signatureVerified: true;
  feeBps: 0;
}>;

/**
 * Treats the API as discovery only. Every economic field displayed in review
 * is bound back to canonical bytes, their SHA-256 id, protocol config, and the
 * maker's Ed25519 signature before the result is returned.
 */
export async function verifyOfferForReview(input: {
  detail: OfferDetailResponse;
  config: ProtocolConfigResponse;
  expectedMint: string;
  nowUnix: bigint;
}): Promise<VerifiedOfferReview> {
  const { detail, config, expectedMint, nowUnix } = input;
  if (config.feeBps !== 0) fail('UNEXPECTED_FEE', 'V1 requires a zero protocol fee.');
  if (detail.status !== 'open' || detail.validity.state !== 'valid') {
    fail('OFFER_NOT_OPEN', 'This offer is no longer open and valid.');
  }
  if (isExpiredAt(detail.expiry, nowUnix)) {
    fail('OFFER_EXPIRED', 'This offer has expired according to the local display clock.');
  }

  let canonicalBytes: Uint8Array;
  let canonical: CanonicalOffer;
  let makerSignature: Uint8Array;
  try {
    canonicalBytes = base64ToBytes(detail.canonicalBytesBase64);
    canonical = decodeCanonicalOffer(canonicalBytes);
    makerSignature = decodeBase58Bytes(detail.makerSignatureBase58, 64);
  } catch {
    fail('MALFORMED_SIGNED_OFFER', 'The signed offer payload is malformed.');
  }

  const offerHash = await sha256(canonicalBytes);
  const actualHash = bytesToHex(offerHash);
  if (actualHash !== detail.offerHash) {
    fail('OFFER_HASH_MISMATCH', 'The signed offer bytes do not match the offer id.');
  }
  if (
    canonical.clusterGenesisHash !== config.clusterGenesisHash ||
    canonical.programId !== config.programId
  ) {
    fail('DOMAIN_MISMATCH', 'The signed offer targets a different Solana cluster or program.');
  }
  if (
    canonical.maker !== detail.maker ||
    canonical.taker !== detail.taker ||
    canonical.expiryUnix !== detail.expiry
  ) {
    fail('PRESENTATION_MISMATCH', 'Displayed offer identity or expiry differs from signed bytes.');
  }
  const get = canonical.get[0];
  if (
    get.mint !== expectedMint ||
    get.mint !== detail.get.asset.mint ||
    get.tokenProgram !== detail.get.asset.tokenProgram
  ) {
    fail('TARGET_MISMATCH', 'The signed target does not match the active page mint.');
  }
  const allowedPrograms = new Set(config.allowedTokenPrograms);
  const nftLegs = [get, ...canonical.give.filter((leg) => leg.type === 'nft')];
  if (nftLegs.some((leg) => !allowedPrograms.has(leg.tokenProgram))) {
    fail(
      'UNSUPPORTED_TOKEN_PROGRAM',
      'The signed offer uses a token program not allowed by config.',
    );
  }
  const giveNftCount = canonical.give.filter((leg) => leg.type === 'nft').length;
  if (giveNftCount > config.maxGiveNfts) {
    fail('BASKET_LIMIT', 'The signed offer exceeds the configured NFT basket limit.');
  }
  const usdc = canonical.give.find((leg) => leg.type === 'spl_token');
  if (usdc !== undefined && usdc.mint !== config.usdcMint) {
    fail('USDC_MINT_MISMATCH', 'The signed token leg is not the configured USDC mint.');
  }
  assertSameGive(detail, canonical);

  const signatureVerified = await verifyEd25519({
    publicKey: decodeBase58Bytes(canonical.maker, 32),
    signature: makerSignature,
    message: createOfferSignatureEnvelope(offerHash),
  });
  if (!signatureVerified) fail('INVALID_MAKER_SIGNATURE', 'The maker signature is invalid.');

  return {
    detail,
    canonical,
    canonicalBytes,
    makerSignature,
    signatureVerified: true,
    feeBps: 0,
  };
}
