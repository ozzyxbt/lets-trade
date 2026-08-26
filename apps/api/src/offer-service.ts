import { createHash } from 'node:crypto';

import type { DeskRepository, StoredOffer } from '@desk/db';
import { IdempotencyConflictError, OfferReplayConflictError } from '@desk/db';
import {
  CanonicalOfferPolicyError,
  base64ToBytes,
  bytesEqual,
  bytesToBase64,
  decodeBase58Bytes,
  decodeCanonicalOffer,
  encodeBase58,
  encodeCanonicalOffer,
  getCanonicalOfferPolicyViolations,
  hexToBytes,
  type CanonicalOffer,
} from '@desk/domain';

import type { ApiRuntimeConfig } from './config.js';
import { decodeOfferCursor, encodeOfferCursor } from './cursor.js';
import { ApiError } from './errors.js';
import type { OfferChainValidator } from './chain-validator.js';
import { OfferChainValidationError } from './chain-validator.js';
import type { FixedWindowRateLimiter } from './rate-limit.js';
import type { CreateOfferRequest } from './schemas.js';
import { verifyCanonicalOfferSignature } from './signature.js';

function sha256Hex(...parts: readonly (string | Uint8Array)[]): string {
  const hash = createHash('sha256');
  for (const part of parts) {
    const bytes = typeof part === 'string' ? Buffer.from(part, 'utf8') : Buffer.from(part);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    hash.update(length);
    hash.update(bytes);
  }
  return hash.digest('hex');
}

function canonicalOfferHash(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function canonicalRequestFingerprint(
  request: CreateOfferRequest,
  canonicalBytes: Uint8Array,
  signature: Uint8Array,
): string {
  const source = {
    giveNfts: [...request.sourceAccounts.giveNfts]
      .sort((left, right) => left.mint.localeCompare(right.mint))
      .map(({ mint, tokenAccount }) => ({ mint, tokenAccount })),
    usdcTokenAccount: request.sourceAccounts.usdcTokenAccount ?? null,
  };
  const presentation = {
    note: request.presentation?.note ?? null,
    marketplace: request.presentation?.marketplace ?? null,
    pageUrl: request.presentation?.pageUrl ?? null,
  };
  const lookupTable = {
    address: request.lookupTable.address,
    addresses: request.lookupTable.addresses,
  };
  return sha256Hex(
    canonicalBytes,
    signature,
    JSON.stringify(source),
    JSON.stringify(lookupTable),
    JSON.stringify(presentation),
  );
}

function assertSourceAccountShape(offer: CanonicalOffer, request: CreateOfferRequest): void {
  const giveNfts = offer.give.filter((leg) => leg.type === 'nft');
  const requestByMint = new Map<string, string>();
  const seenAccounts = new Set<string>();
  for (const source of request.sourceAccounts.giveNfts) {
    if (requestByMint.has(source.mint) || seenAccounts.has(source.tokenAccount)) {
      throw new ApiError({
        code: 'SOURCE_ACCOUNT_MISMATCH',
        message: 'Give NFT source mints and token accounts must be unique.',
        statusCode: 422,
      });
    }
    requestByMint.set(source.mint, source.tokenAccount);
    seenAccounts.add(source.tokenAccount);
  }
  if (
    requestByMint.size !== giveNfts.length ||
    giveNfts.some((leg) => !requestByMint.has(leg.mint))
  ) {
    throw new ApiError({
      code: 'SOURCE_ACCOUNT_MISMATCH',
      message: 'Source accounts must exactly match the canonical give NFT set.',
      statusCode: 422,
    });
  }

  const usdc = offer.give.find((leg) => leg.type === 'spl_token');
  const suppliedUsdc = request.sourceAccounts.usdcTokenAccount;
  if ((usdc === undefined) !== (suppliedUsdc === undefined)) {
    throw new ApiError({
      code: 'SOURCE_ACCOUNT_MISMATCH',
      message: 'A USDC source account must be present if and only if the offer has a USDC leg.',
      statusCode: 422,
    });
  }
  if (suppliedUsdc !== undefined && seenAccounts.has(suppliedUsdc)) {
    throw new ApiError({
      code: 'SOURCE_ACCOUNT_MISMATCH',
      message: 'One token account cannot serve more than one economic leg.',
      statusCode: 422,
    });
  }
}

function offerValidity(offer: StoredOffer) {
  const valid =
    offer.status === 'open' || offer.status === 'fill_pending' || offer.status === 'accepted';
  return {
    state: valid ? ('valid' as const) : ('invalid' as const),
    reason: offer.statusReason,
    checkedSlot: offer.statusSlot,
  };
}

export function storedOfferListItem(offer: StoredOffer) {
  const give = [
    ...offer.giveNfts.map((leg) => ({
      type: 'nft' as const,
      asset: {
        chain: 'solana' as const,
        mint: leg.mint,
        standard: 'metaplex_nft' as const,
        tokenProgram: leg.tokenProgram,
      },
    })),
    ...(offer.usdc === null
      ? []
      : [
          {
            type: 'spl_token' as const,
            mint: offer.usdc.mint,
            amount: offer.usdc.amountBaseUnits,
            decimals: offer.usdc.decimals,
          },
        ]),
  ];
  return {
    offerHash: offer.offerHash,
    maker: offer.maker,
    taker: offer.taker,
    get: {
      type: 'nft' as const,
      asset: {
        chain: 'solana' as const,
        mint: offer.getMint,
        standard: 'metaplex_nft' as const,
        tokenProgram: offer.getTokenProgram,
      },
    },
    give,
    expiry: offer.expiryUnix,
    status: offer.status,
    validity: offerValidity(offer),
    presentation: {
      note: offer.note,
      marketplace: offer.marketplace,
      pageUrl: offer.pageUrl,
    },
    advisoryValues: null,
    createdAt: offer.createdAt,
    updatedAt: offer.updatedAt,
  };
}

export function storedOfferDetail(offer: StoredOffer) {
  return {
    ...storedOfferListItem(offer),
    canonicalBytesBase64: bytesToBase64(offer.canonicalBytes),
    makerSignatureBase58: encodeBase58(offer.makerSignature),
    sourceAccounts: {
      giveNfts: offer.giveNfts.map(({ mint, sourceTokenAccount }) => ({
        mint,
        tokenAccount: sourceTokenAccount,
      })),
      ...(offer.usdc === null ? {} : { usdcTokenAccount: offer.usdc.sourceTokenAccount }),
    },
    lookupTable: offer.lookupTable,
  };
}

export type OfferServiceOptions = {
  readonly repository: DeskRepository;
  readonly validator: OfferChainValidator;
  readonly config: ApiRuntimeConfig;
  readonly rateLimiters: Readonly<{
    maker: FixedWindowRateLimiter;
    asset: FixedWindowRateLimiter;
    makerAsset: FixedWindowRateLimiter;
  }>;
  readonly now?: () => Date;
};

export class OfferService {
  readonly #repository: DeskRepository;
  readonly #validator: OfferChainValidator;
  readonly #config: ApiRuntimeConfig;
  readonly #rateLimiters: OfferServiceOptions['rateLimiters'];
  readonly #now: () => Date;

  public constructor(options: OfferServiceOptions) {
    this.#repository = options.repository;
    this.#validator = options.validator;
    this.#config = options.config;
    this.#rateLimiters = options.rateLimiters;
    this.#now = options.now ?? (() => new Date());
  }

  public async create(request: CreateOfferRequest) {
    let canonicalBytes: Uint8Array;
    let offer: CanonicalOffer;
    try {
      canonicalBytes = base64ToBytes(request.canonicalBytesBase64);
      offer = decodeCanonicalOffer(canonicalBytes);
      if (!bytesEqual(encodeCanonicalOffer(offer), canonicalBytes)) {
        throw new Error('canonical mismatch');
      }
    } catch {
      throw new ApiError({
        code: 'INVALID_CANONICAL_OFFER',
        message: 'Canonical offer bytes could not be decoded and re-encoded exactly.',
        statusCode: 400,
      });
    }

    const signature = decodeBase58Bytes(request.makerSignatureBase58, 64);
    if (!verifyCanonicalOfferSignature(canonicalBytes, offer.maker, request.makerSignatureBase58)) {
      throw new ApiError({
        code: 'INVALID_OFFER_SIGNATURE',
        message: 'The maker signature does not verify over the canonical offer hash envelope.',
        statusCode: 401,
      });
    }
    assertSourceAccountShape(offer, request);

    const offerHash = canonicalOfferHash(canonicalBytes);
    const requestHash = canonicalRequestFingerprint(request, canonicalBytes, signature);
    const idempotencyScope = `offers:${offer.maker}`;
    const replayCheckedAt = this.#now();
    const replayExpiresAt = new Date(
      replayCheckedAt.getTime() + this.#config.idempotencyTtlSeconds * 1000,
    ).toISOString();
    try {
      const replay = await this.#repository.bindCreateOfferReplay({
        scope: idempotencyScope,
        key: request.idempotencyKey,
        requestHash,
        offerHash,
        expiresAt: replayExpiresAt,
      });
      if (replay !== null) {
        return {
          replayed: true,
          body: {
            offerHash: replay.offer.offerHash,
            status: replay.offer.status,
            validity: { chain: 'valid' as const, checkedAt: replay.validationCheckedAt },
            createdAt: replay.offer.createdAt,
          },
        };
      }
    } catch (error) {
      if (error instanceof IdempotencyConflictError) this.#idempotencyConflict();
      if (error instanceof OfferReplayConflictError) this.#offerReplayConflict();
      throw error;
    }

    // Only a new, authenticated fingerprint consumes mutation quotas. Exact
    // retries return above without mutable chain validation or quota changes.
    this.#rateLimiters.maker.consume(`offers:maker\u0000${offer.maker}`);
    this.#rateLimiters.asset.consume(`offers:asset\u0000${offer.get[0].mint}`);
    this.#rateLimiters.makerAsset.consume(
      `offers:maker-asset\u0000${offer.maker}\u0000${offer.get[0].mint}`,
    );
    let chainValidation;
    try {
      chainValidation = await this.#validator.validateForCreation({
        offer,
        sourceAccounts: request.sourceAccounts,
        lookupTable: request.lookupTable,
      });
    } catch (error) {
      if (error instanceof OfferChainValidationError) {
        throw new ApiError({
          code: error.code,
          message: error.message,
          statusCode: error.retryable ? 503 : 422,
          retryable: error.retryable,
        });
      }
      throw error;
    }

    const policyViolations = getCanonicalOfferPolicyViolations(offer, {
      clusterGenesisHash: this.#config.clusterGenesisHash,
      programId: this.#config.programId,
      usdcMint: this.#config.usdcMint,
      allowedTokenPrograms: [...this.#config.allowedTokenPrograms],
      maxGiveNfts: this.#config.maxGiveNfts,
      minNonce: chainValidation.minNonce,
      nowUnix: chainValidation.chainUnix,
      maxExpiryWindowSeconds: this.#config.maxOfferTtlSeconds.toString(),
    });
    if (policyViolations.length > 0) {
      const policyError = new CanonicalOfferPolicyError(policyViolations);
      throw new ApiError({
        code: 'OFFER_POLICY_REJECTED',
        message: 'The canonical offer does not match current protocol policy.',
        statusCode: 422,
        details: {
          violations: policyError.violations.map(({ code, path, message }) => ({
            code,
            path,
            message,
          })),
        },
      });
    }

    const giveNfts = offer.give.filter((leg) => leg.type === 'nft');
    const sourceByMint = new Map(
      request.sourceAccounts.giveNfts.map((source) => [source.mint, source.tokenAccount]),
    );
    const usdc = offer.give.find((leg) => leg.type === 'spl_token');
    if (usdc !== undefined && chainValidation.usdcDecimals === null) {
      throw new ApiError({
        code: 'USDC_MINT_INVALID',
        message: 'USDC decimals were not verified from the configured mint.',
        statusCode: 422,
      });
    }

    const now = this.#now();
    const idempotencyExpiresAt = new Date(
      now.getTime() + this.#config.idempotencyTtlSeconds * 1000,
    ).toISOString();
    try {
      const created = await this.#repository.createOffer(
        {
          offerHash,
          version: offer.version,
          chain: 'solana',
          cluster: this.#config.cluster,
          clusterGenesisHash: offer.clusterGenesisHash,
          programId: offer.programId,
          maker: offer.maker,
          taker: offer.taker,
          getMint: offer.get[0].mint,
          getTokenProgram: offer.get[0].tokenProgram,
          canonicalBytes,
          makerSignature: signature,
          expiryUnix: offer.expiryUnix,
          nonce: offer.nonce,
          salt: hexToBytes(offer.salt),
          status: 'open',
          statusReason: null,
          statusSlot: chainValidation.checkedSlot,
          statusCommitment: 'finalized',
          settlementTxSignature: null,
          note: request.presentation?.note ?? null,
          marketplace: request.presentation?.marketplace ?? null,
          pageUrl: request.presentation?.pageUrl ?? null,
          lookupTable: request.lookupTable,
          giveNfts: giveNfts.map((leg, position) => ({
            position,
            mint: leg.mint,
            tokenProgram: leg.tokenProgram,
            sourceTokenAccount: sourceByMint.get(leg.mint)!,
          })),
          usdc:
            usdc === undefined
              ? null
              : {
                  mint: usdc.mint,
                  amountBaseUnits: usdc.amountBaseUnits,
                  decimals: chainValidation.usdcDecimals!,
                  sourceTokenAccount: request.sourceAccounts.usdcTokenAccount!,
                },
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
        },
        {
          scope: idempotencyScope,
          key: request.idempotencyKey,
          requestHash,
          expiresAt: idempotencyExpiresAt,
          validationCheckedAt: chainValidation.checkedAt,
        },
      );
      return {
        replayed: created.replayed,
        body: {
          offerHash: created.offer.offerHash,
          status: created.offer.status,
          validity: { chain: 'valid' as const, checkedAt: created.validationCheckedAt },
          createdAt: created.offer.createdAt,
        },
      };
    } catch (error) {
      if (error instanceof IdempotencyConflictError) this.#idempotencyConflict();
      if (error instanceof OfferReplayConflictError) this.#offerReplayConflict();
      throw error;
    }
  }

  #idempotencyConflict(): never {
    throw new ApiError({
      code: 'IDEMPOTENCY_KEY_REUSED',
      message: 'The idempotency key was already used for a different request.',
      statusCode: 409,
    });
  }

  #offerReplayConflict(): never {
    throw new ApiError({
      code: 'OFFER_REPLAY_MISMATCH',
      message: 'The stored offer hash is bound to different source or presentation data.',
      statusCode: 409,
    });
  }

  public async list(query: {
    readonly chain: 'solana';
    readonly mint: string;
    readonly status: StoredOffer['status'];
    readonly cursor?: string;
    readonly limit: number;
  }) {
    const page = await this.#repository.listOffers({
      chain: query.chain,
      mint: query.mint,
      status: query.status,
      ...(query.cursor === undefined ? {} : { cursor: decodeOfferCursor(query.cursor) }),
      limit: query.limit,
    });
    return {
      items: page.items.map(storedOfferListItem),
      nextCursor: page.nextCursor === null ? null : encodeOfferCursor(page.nextCursor),
    };
  }

  public async detail(offerHash: string) {
    const offer = await this.#repository.getOffer(offerHash);
    if (offer === null) {
      throw new ApiError({
        code: 'OFFER_NOT_FOUND',
        message: 'No offer exists with that hash.',
        statusCode: 404,
      });
    }
    return storedOfferDetail(offer);
  }
}
