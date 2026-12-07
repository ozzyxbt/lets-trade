import { z, type ZodType } from 'zod';
import { SolanaAddressSchema } from '@desk/domain';

import {
  ApiErrorEnvelopeSchema,
  AssetListResponseSchema,
  AssetPreferenceRequestSchema,
  AssetPreferenceResponseSchema,
  AssetPreferencesResponseSchema,
  CancelObservationRequestSchema,
  CancelObservationResponseSchema,
  CreateOfferRequestSchema,
  CreateOfferResponseSchema,
  HealthResponseSchema,
  InboxResponseSchema,
  OfferDetailResponseSchema,
  OfferHashSchema,
  OfferListResponseSchema,
  OfferAttemptRequestSchema,
  OfferAttemptResponseSchema,
  OfferStatusSchema,
  ProtocolConfigResponseSchema,
  ReadyResponseSchema,
  type ApiErrorEnvelope,
  type CreateOfferRequest,
  type AssetPreferenceRequest,
  type CancelObservationRequest,
  type OfferAttemptRequest,
} from './schemas.js';

export class DeskApiError extends Error {
  public readonly status: number;
  public readonly envelope: ApiErrorEnvelope;

  public constructor(status: number, envelope: ApiErrorEnvelope) {
    super(envelope.error.message);
    this.name = 'DeskApiError';
    this.status = status;
    this.envelope = envelope;
  }
}

export class DeskApiProtocolError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'DeskApiProtocolError';
  }
}

export class DeskApiTransportError extends Error {
  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DeskApiTransportError';
  }
}

export type DeskApiClientOptions = {
  readonly baseUrl: string;
  readonly fetch?: typeof globalThis.fetch;
};

export type RequestOptions = { readonly signal?: AbortSignal };

export class DeskApiClient {
  readonly #baseUrl: URL;
  readonly #fetch: typeof globalThis.fetch;

  public constructor(options: DeskApiClientOptions) {
    const url = new URL(options.baseUrl);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
      throw new Error('API base URL must be an HTTP(S) URL without credentials');
    }
    url.pathname = url.pathname.replace(/\/*$/, '/');
    url.search = '';
    url.hash = '';
    this.#baseUrl = url;
    this.#fetch = options.fetch ?? globalThis.fetch;
  }

  public health(options: RequestOptions = {}) {
    return this.#request('health', HealthResponseSchema, {
      method: 'GET',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  }

  public ready(options: RequestOptions = {}) {
    return this.#request('ready', ReadyResponseSchema, {
      method: 'GET',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  }

  public config(options: RequestOptions = {}) {
    return this.#request('v1/config', ProtocolConfigResponseSchema, {
      method: 'GET',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  }

  public listOffers(
    input: {
      readonly mint: string;
      readonly status?: z.input<typeof OfferStatusSchema>;
      readonly cursor?: string;
      readonly limit?: number;
    },
    options: RequestOptions = {},
  ) {
    const query = z
      .object({
        mint: SolanaAddressSchema,
        status: OfferStatusSchema.optional(),
        cursor: z.string().min(1).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      })
      .strict()
      .parse(input);
    const parameters = new URLSearchParams({ chain: 'solana', mint: query.mint });
    if (query.status !== undefined) parameters.set('status', query.status);
    if (query.cursor !== undefined) parameters.set('cursor', query.cursor);
    if (query.limit !== undefined) parameters.set('limit', query.limit.toString());
    return this.#request(`v1/offers?${parameters.toString()}`, OfferListResponseSchema, {
      method: 'GET',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  }

  public getOffer(offerHash: string, options: RequestOptions = {}) {
    const parsedHash = OfferHashSchema.parse(offerHash);
    return this.#request(`v1/offers/${parsedHash}`, OfferDetailResponseSchema, {
      method: 'GET',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  }

  public createOffer(input: CreateOfferRequest, options: RequestOptions = {}) {
    const body = CreateOfferRequestSchema.parse(input);
    return this.#request('v1/offers', CreateOfferResponseSchema, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  }

  public listInbox(
    input: { readonly address: string; readonly cursor?: string; readonly limit?: number },
    options: RequestOptions = {},
  ) {
    const query = z
      .object({
        address: SolanaAddressSchema,
        cursor: z.string().min(1).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      })
      .strict()
      .parse(input);
    const parameters = new URLSearchParams({ address: query.address });
    if (query.cursor !== undefined) parameters.set('cursor', query.cursor);
    if (query.limit !== undefined) parameters.set('limit', query.limit.toString());
    return this.#request(`v1/inbox?${parameters.toString()}`, InboxResponseSchema, {
      method: 'GET',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  }

  public recordCancelObservation(
    offerHash: string,
    input: CancelObservationRequest,
    options: RequestOptions = {},
  ) {
    const parsedHash = OfferHashSchema.parse(offerHash);
    const body = CancelObservationRequestSchema.parse(input);
    return this.#request(
      `v1/offers/${parsedHash}/cancel-observation`,
      CancelObservationResponseSchema,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
    );
  }

  public recordOfferAttempt(
    offerHash: string,
    input: OfferAttemptRequest,
    options: RequestOptions = {},
  ) {
    const parsedHash = OfferHashSchema.parse(offerHash);
    const body = OfferAttemptRequestSchema.parse(input);
    return this.#request(`v1/offers/${parsedHash}/attempts`, OfferAttemptResponseSchema, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  }

  public listAssets(
    input: {
      readonly owner: string;
      readonly allowlisted?: boolean;
      readonly collections?: readonly string[];
      readonly cursor?: string;
      readonly limit?: number;
    },
    options: RequestOptions = {},
  ) {
    const query = z
      .object({
        owner: SolanaAddressSchema,
        allowlisted: z.boolean().optional(),
        collections: z.array(SolanaAddressSchema).min(1).max(20).optional(),
        cursor: z.string().min(1).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      })
      .strict()
      .parse(input);
    const parameters = new URLSearchParams({ owner: query.owner });
    if (query.allowlisted !== undefined) {
      parameters.set('allowlisted', query.allowlisted ? 'true' : 'false');
    }
    if (query.collections !== undefined && query.collections.length > 0) {
      parameters.set('collections', [...new Set(query.collections)].join(','));
    }
    if (query.cursor !== undefined) parameters.set('cursor', query.cursor);
    if (query.limit !== undefined) parameters.set('limit', query.limit.toString());
    return this.#request(`v1/assets?${parameters.toString()}`, AssetListResponseSchema, {
      method: 'GET',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  }

  public setAssetPreference(
    mint: string,
    input: AssetPreferenceRequest,
    options: RequestOptions = {},
  ) {
    const parsedMint = SolanaAddressSchema.parse(mint);
    const body = AssetPreferenceRequestSchema.parse(input);
    return this.#request(`v1/assets/${parsedMint}/preferences`, AssetPreferenceResponseSchema, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  }

  public listAssetPreferences(address: string, options: RequestOptions = {}) {
    const parsedAddress = SolanaAddressSchema.parse(address);
    const parameters = new URLSearchParams({ address: parsedAddress });
    return this.#request(
      `v1/assets/preferences?${parameters.toString()}`,
      AssetPreferencesResponseSchema,
      {
        method: 'GET',
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
    );
  }

  async #request<Output>(
    path: string,
    schema: ZodType<Output>,
    init: RequestInit,
  ): Promise<Output> {
    let response: Response;
    try {
      response = await this.#fetch(new URL(path, this.#baseUrl), init);
    } catch (error) {
      throw new DeskApiTransportError('The Desk API request could not be completed.', {
        cause: error,
      });
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.toLowerCase().includes('application/json')) {
      throw new DeskApiProtocolError('Desk API returned a non-JSON response');
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      throw new DeskApiProtocolError(
        `Desk API returned malformed JSON${error instanceof Error ? `: ${error.message}` : ''}`,
      );
    }
    if (!response.ok) {
      const envelope = ApiErrorEnvelopeSchema.safeParse(payload);
      if (!envelope.success) {
        throw new DeskApiProtocolError('Desk API error response did not match the error envelope');
      }
      throw new DeskApiError(response.status, envelope.data);
    }
    const parsed = schema.safeParse(payload);
    if (!parsed.success) {
      throw new DeskApiProtocolError('Desk API success response did not match its runtime schema');
    }
    return parsed.data;
  }
}
