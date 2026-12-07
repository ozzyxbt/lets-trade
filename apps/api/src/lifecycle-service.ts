import { createHash } from 'node:crypto';

import type { DeskRepository, StoredOffer } from '@desk/db';
import {
  AssetOwnerConflictError,
  ObservationConflictError,
  SignedIntentConflictError,
} from '@desk/db';

import type { ApiRuntimeConfig } from './config.js';
import {
  decodeAssetCursor,
  decodeOfferCursor,
  encodeAssetCursor,
  encodeOfferCursor,
} from './cursor.js';
import { ApiError } from './errors.js';
import { storedOfferListItem } from './offer-service.js';
import type { FixedWindowRateLimiter } from './rate-limit.js';
import type {
  AssetPreferenceRequest,
  CancelObservationRequest,
  OfferAttemptRequest,
} from './schemas.js';
import { encodeSignedIntent, type SignedIntentPayload } from './signed-intents.js';
import { verifyEd25519Signature } from './signature.js';

const MAX_INTENT_LIFETIME_SECONDS = 300n;
const MAX_FUTURE_CLOCK_SKEW_SECONDS = 30n;

function sha256Hex(value: Uint8Array | string): string {
  return createHash('sha256').update(value).digest('hex');
}

function signedPayload(
  request: CancelObservationRequest | OfferAttemptRequest | AssetPreferenceRequest,
): SignedIntentPayload {
  // The encoder selects an explicit action-specific field tuple and therefore
  // ignores the transport-only signatureBase58 property.
  return request;
}

function currentOfferStatus(offer: StoredOffer) {
  return { status: offer.status, statusCommitment: offer.statusCommitment };
}

export type LifecycleServiceOptions = {
  readonly repository: DeskRepository;
  readonly config: ApiRuntimeConfig;
  readonly signerRateLimiter: FixedWindowRateLimiter;
  readonly now?: () => Date;
};

export class LifecycleService {
  readonly #repository: DeskRepository;
  readonly #config: ApiRuntimeConfig;
  readonly #signerRateLimiter: FixedWindowRateLimiter;
  readonly #now: () => Date;

  public constructor(options: LifecycleServiceOptions) {
    this.#repository = options.repository;
    this.#config = options.config;
    this.#signerRateLimiter = options.signerRateLimiter;
    this.#now = options.now ?? (() => new Date());
  }

  #verifyIntent(request: CancelObservationRequest | OfferAttemptRequest | AssetPreferenceRequest): {
    readonly message: Uint8Array;
    readonly expiresAt: string;
  } {
    if (
      request.clusterGenesisHash !== this.#config.clusterGenesisHash ||
      request.programId !== this.#config.programId
    ) {
      throw new ApiError({
        code: 'INTENT_SCOPE_MISMATCH',
        message: 'The signed intent targets a different cluster or program.',
        statusCode: 400,
      });
    }
    const nowUnix = BigInt(Math.floor(this.#now().getTime() / 1000));
    const issuedAt = BigInt(request.issuedAtUnix);
    const expiresAt = BigInt(request.expiresAtUnix);
    if (expiresAt <= issuedAt || expiresAt - issuedAt > MAX_INTENT_LIFETIME_SECONDS) {
      throw new ApiError({
        code: 'INTENT_TIME_INVALID',
        message: 'Signed intents must use a positive lifetime no longer than five minutes.',
        statusCode: 400,
      });
    }
    if (issuedAt > nowUnix + MAX_FUTURE_CLOCK_SKEW_SECONDS) {
      throw new ApiError({
        code: 'INTENT_NOT_YET_VALID',
        message: 'The signed intent timestamp is too far in the future.',
        statusCode: 401,
      });
    }
    if (expiresAt < nowUnix) {
      throw new ApiError({
        code: 'INTENT_EXPIRED',
        message: 'The signed intent has expired.',
        statusCode: 401,
      });
    }
    const message = encodeSignedIntent(signedPayload(request));
    if (!verifyEd25519Signature(message, request.signer, request.signatureBase58)) {
      throw new ApiError({
        code: 'INVALID_INTENT_SIGNATURE',
        message: 'The wallet signature does not verify over the exact signed intent.',
        statusCode: 401,
      });
    }
    this.#signerRateLimiter.consume(`signed-write:signer\u0000${request.signer}`);
    return { message, expiresAt: new Date(Number(expiresAt) * 1000).toISOString() };
  }

  public async listInbox(input: {
    readonly address: string;
    readonly cursor?: string;
    readonly limit: number;
  }) {
    const page = await this.#repository.listInbox({
      address: input.address,
      limit: input.limit,
      ...(input.cursor === undefined ? {} : { cursor: decodeOfferCursor(input.cursor) }),
    });
    return {
      items: page.items.map((offer) => ({
        ...storedOfferListItem(offer),
        direction: offer.maker === input.address ? ('outbound' as const) : ('inbound' as const),
      })),
      nextCursor: page.nextCursor === null ? null : encodeOfferCursor(page.nextCursor),
    };
  }

  public async listAssets(input: {
    readonly owner: string;
    readonly allowlisted?: boolean;
    readonly collections?: readonly string[];
    readonly cursor?: string;
    readonly limit: number;
  }) {
    const page = await this.#repository.listAssets({
      owner: input.owner,
      limit: input.limit,
      ...(input.allowlisted === undefined ? {} : { allowlisted: input.allowlisted }),
      ...(input.collections === undefined ? {} : { collections: input.collections }),
      ...(input.cursor === undefined ? {} : { cursor: decodeAssetCursor(input.cursor) }),
    });
    return {
      items: page.items,
      nextCursor: page.nextCursor === null ? null : encodeAssetCursor(page.nextCursor),
    };
  }

  public async listPreferences(owner: string) {
    const preferences = await this.#repository.listAssetPreferences(owner);
    return {
      items: preferences.map(({ owner: preferenceOwner, mint, acceptingOffers, updatedAt }) => ({
        owner: preferenceOwner,
        mint,
        acceptingOffers,
        updatedAt,
      })),
    };
  }

  public async cancelObservation(offerHash: string, request: CancelObservationRequest) {
    if (request.offerHash !== offerHash) this.#pathMismatch();
    const offer = await this.#repository.getOffer(offerHash);
    if (offer === null) this.#offerNotFound();
    if (request.signer !== offer.maker) {
      throw new ApiError({
        code: 'NOT_OFFER_MAKER',
        message: 'Only the offer maker may report its cancellation transaction.',
        statusCode: 403,
      });
    }
    const verified = this.#verifyIntent(request);
    try {
      const result = await this.#repository.recordCancelObservation(
        {
          offerHash,
          maker: request.signer,
          txSignature: request.txSignature,
          signature: request.signatureBase58,
          intentNonce: request.nonce,
          issuedAtUnix: request.issuedAtUnix,
          expiresAtUnix: request.expiresAtUnix,
        },
        {
          action: 'cancel_observation',
          signer: request.signer,
          nonce: request.nonce,
          requestHash: sha256Hex(verified.message),
          expiresAt: verified.expiresAt,
        },
      );
      return {
        replayed: result.replayed,
        body: {
          observation: 'unverified' as const,
          txSignature: result.value.txSignature,
          ...currentOfferStatus(offer),
          createdAt: result.value.createdAt,
        },
      };
    } catch (error) {
      this.#translateRepositoryError(error);
    }
  }

  public async recordAttempt(offerHash: string, request: OfferAttemptRequest) {
    if (request.offerHash !== offerHash) this.#pathMismatch();
    const offer = await this.#repository.getOffer(offerHash);
    if (offer === null) this.#offerNotFound();
    const target = await this.#repository.getAsset(offer.getMint);
    if (offer.taker !== null && offer.taker !== request.signer) {
      throw new ApiError({
        code: 'NOT_CURRENT_TARGET_OWNER',
        message: 'Only the taker named by this offer may report its fill attempt.',
        statusCode: 403,
      });
    }
    let exactFinalizedSettlementTaker: string | null = null;
    if (target?.owner !== request.signer && offer.settlementTxSignature === request.txSignature) {
      exactFinalizedSettlementTaker = await this.#repository.getFinalizedSettlementTaker(
        offerHash,
        request.txSignature,
      );
    }
    if (target?.owner !== request.signer && exactFinalizedSettlementTaker !== request.signer) {
      throw new ApiError({
        code: 'NOT_CURRENT_TARGET_OWNER',
        message:
          'Only the indexed current target owner or the taker proven by this exact finalized settlement may report a fill attempt.',
        statusCode: 403,
      });
    }
    const verified = this.#verifyIntent(request);
    try {
      const result = await this.#repository.recordOfferAttempt(
        {
          id: sha256Hex(`attempt\u0000${offerHash}\u0000${request.txSignature}`),
          offerHash,
          observer: request.signer,
          txSignature: request.txSignature,
          state: request.outcome === 'submitted' ? 'client_submitted' : 'client_failed',
          errorCode: request.errorCode,
          signature: request.signatureBase58,
          intentNonce: request.nonce,
          issuedAtUnix: request.issuedAtUnix,
          expiresAtUnix: request.expiresAtUnix,
        },
        {
          action: 'offer_attempt',
          signer: request.signer,
          nonce: request.nonce,
          requestHash: sha256Hex(verified.message),
          expiresAt: verified.expiresAt,
        },
      );
      return {
        replayed: result.replayed,
        body: {
          attemptId: result.value.id,
          observation: 'unverified' as const,
          state: result.value.state,
          txSignature: result.value.txSignature,
          ...currentOfferStatus(offer),
          createdAt: result.value.createdAt,
        },
      };
    } catch (error) {
      this.#translateRepositoryError(error);
    }
  }

  public async setPreference(mint: string, request: AssetPreferenceRequest) {
    if (request.mint !== mint) this.#pathMismatch();
    const verified = this.#verifyIntent(request);
    try {
      const result = await this.#repository.upsertAssetPreference(
        {
          owner: request.signer,
          mint,
          acceptingOffers: request.acceptingOffers,
          signature: request.signatureBase58,
          intentNonce: request.nonce,
          issuedAtUnix: request.issuedAtUnix,
          expiresAtUnix: request.expiresAtUnix,
        },
        {
          action: 'asset_preference',
          signer: request.signer,
          nonce: request.nonce,
          requestHash: sha256Hex(verified.message),
          expiresAt: verified.expiresAt,
        },
      );
      return {
        replayed: result.replayed,
        body: {
          owner: result.value.owner,
          mint: result.value.mint,
          acceptingOffers: result.value.acceptingOffers,
          updatedAt: result.value.updatedAt,
        },
      };
    } catch (error) {
      this.#translateRepositoryError(error);
    }
  }

  #pathMismatch(): never {
    throw new ApiError({
      code: 'INTENT_RESOURCE_MISMATCH',
      message: 'The signed resource does not match the request path.',
      statusCode: 400,
    });
  }

  #offerNotFound(): never {
    throw new ApiError({
      code: 'OFFER_NOT_FOUND',
      message: 'No offer exists with that hash.',
      statusCode: 404,
    });
  }

  #translateRepositoryError(error: unknown): never {
    if (error instanceof SignedIntentConflictError) {
      throw new ApiError({
        code: 'INTENT_NONCE_REUSED',
        message: 'The signed intent nonce was already used for a different request.',
        statusCode: 409,
      });
    }
    if (error instanceof ObservationConflictError) {
      throw new ApiError({
        code: 'TRANSACTION_OBSERVATION_CONFLICT',
        message: 'The transaction signature is already bound to another observation.',
        statusCode: 409,
      });
    }
    if (error instanceof AssetOwnerConflictError) {
      throw new ApiError({
        code: 'ASSET_OWNER_CHANGED',
        message: 'The indexed asset owner no longer matches the signed intent.',
        statusCode: 409,
      });
    }
    throw error;
  }
}
