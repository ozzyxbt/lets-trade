import { randomUUID } from 'node:crypto';

import type { DeskRepository } from '@desk/db';
import Fastify, { type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';

import type { OfferChainValidator } from './chain-validator.js';
import type { ApiRuntimeConfig } from './config.js';
import { publicProtocolConfig } from './config.js';
import { ApiError, invalidRequest } from './errors.js';
import { LifecycleService } from './lifecycle-service.js';
import { OfferService } from './offer-service.js';
import { FixedWindowRateLimiter } from './rate-limit.js';
import {
  CONFIG_ROUTE_SCHEMA,
  CANCEL_OBSERVATION_ROUTE_SCHEMA,
  CREATE_OFFER_ROUTE_SCHEMA,
  HEALTH_ROUTE_SCHEMA,
  LIST_OFFERS_ROUTE_SCHEMA,
  INBOX_ROUTE_SCHEMA,
  LIST_ASSETS_ROUTE_SCHEMA,
  LIST_ASSET_PREFERENCES_ROUTE_SCHEMA,
  OFFER_DETAIL_ROUTE_SCHEMA,
  OFFER_ATTEMPT_ROUTE_SCHEMA,
  PUT_ASSET_PREFERENCE_ROUTE_SCHEMA,
  READY_ROUTE_SCHEMA,
} from './route-schemas.js';
import {
  AssetPreferenceRequestSchema,
  AssetPreferencesQuerySchema,
  CancelObservationRequestSchema,
  CreateOfferRequestSchema,
  InboxQuerySchema,
  ListAssetsQuerySchema,
  ListOffersQuerySchema,
  MintParameterSchema,
  OfferHashParameterSchema,
  OfferAttemptRequestSchema,
} from './schemas.js';

export type BuildApiServerOptions = {
  readonly repository: DeskRepository;
  readonly validator: OfferChainValidator;
  readonly config: ApiRuntimeConfig;
  readonly logger?: boolean;
  readonly now?: () => Date;
};

function errorEnvelope(error: ApiError, requestId: string) {
  return {
    error: {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      requestId,
      details: error.details,
    },
  };
}

function normalizedError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof ZodError) return invalidRequest(error);
  const maybeStatus = error as {
    readonly statusCode?: unknown;
    readonly validation?: unknown;
  };
  if (Array.isArray(maybeStatus.validation)) {
    return new ApiError({
      code: 'INVALID_REQUEST',
      message: 'The request does not match the API contract.',
      statusCode: 400,
      details: {
        issues: maybeStatus.validation.map((issue: unknown) => {
          const record = issue as {
            readonly instancePath?: unknown;
            readonly keyword?: unknown;
            readonly message?: unknown;
          };
          return {
            path: typeof record.instancePath === 'string' ? record.instancePath : '',
            code: typeof record.keyword === 'string' ? record.keyword : 'validation',
            message: typeof record.message === 'string' ? record.message : 'Invalid value',
          };
        }),
      },
    });
  }
  if (maybeStatus.statusCode === 400) {
    return new ApiError({
      code: 'MALFORMED_JSON',
      message: 'The request body is not valid JSON.',
      statusCode: 400,
    });
  }
  return new ApiError({
    code: 'INTERNAL_ERROR',
    message: 'The server could not complete the request.',
    statusCode: 500,
    retryable: true,
  });
}

export function buildApiServer(options: BuildApiServerOptions): FastifyInstance {
  const server = Fastify({
    logger:
      options.logger === false
        ? false
        : {
            level: process.env.LOG_LEVEL ?? 'info',
            redact: {
              paths: [
                'req.headers.authorization',
                'req.body.canonicalBytesBase64',
                'req.body.makerSignatureBase58',
                'req.body.signatureBase58',
              ],
              censor: '[REDACTED]',
            },
          },
    bodyLimit: 32 * 1024,
    genReqId: () => `req_${randomUUID()}`,
    disableRequestLogging: false,
    ajv: { customOptions: { removeAdditional: false } },
  });
  const allowedOrigins = new Set(options.config.allowedOrigins);
  const limiterClock = options.now === undefined ? {} : { now: () => options.now!().getTime() };
  const offerIpRateLimiter = new FixedWindowRateLimiter({
    limit: options.config.offerRateLimitPerIpHour,
    windowMs: 60 * 60 * 1000,
    ...limiterClock,
  });
  const offerMakerRateLimiter = new FixedWindowRateLimiter({
    limit: options.config.offerRateLimitPerMakerHour,
    windowMs: 60 * 60 * 1000,
    ...limiterClock,
  });
  const offerAssetRateLimiter = new FixedWindowRateLimiter({
    limit: options.config.offerRateLimitPerAssetHour,
    windowMs: 60 * 60 * 1000,
    ...limiterClock,
  });
  const offerMakerAssetRateLimiter = new FixedWindowRateLimiter({
    limit: options.config.offerRateLimitPerMakerAssetHour,
    windowMs: 60 * 60 * 1000,
    ...limiterClock,
  });
  const readRateLimiter = new FixedWindowRateLimiter({
    limit: 300,
    windowMs: 60 * 1000,
    ...limiterClock,
  });
  const signedWriteIpRateLimiter = new FixedWindowRateLimiter({
    limit: 120,
    windowMs: 60 * 60 * 1000,
    ...limiterClock,
  });
  const signedWriteSignerRateLimiter = new FixedWindowRateLimiter({
    limit: 60,
    windowMs: 60 * 60 * 1000,
    ...limiterClock,
  });
  const offerService = new OfferService({
    repository: options.repository,
    validator: options.validator,
    config: options.config,
    rateLimiters: {
      maker: offerMakerRateLimiter,
      asset: offerAssetRateLimiter,
      makerAsset: offerMakerAssetRateLimiter,
    },
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const lifecycleService = new LifecycleService({
    repository: options.repository,
    config: options.config,
    signerRateLimiter: signedWriteSignerRateLimiter,
    ...(options.now === undefined ? {} : { now: options.now }),
  });

  server.addHook('onRequest', async (request, reply) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
    reply.header('cache-control', 'no-store');

    const origin = request.headers.origin;
    if (origin !== undefined) {
      if (!allowedOrigins.has(origin)) {
        throw new ApiError({
          code: 'ORIGIN_NOT_ALLOWED',
          message: 'The request origin is not allowed.',
          statusCode: 403,
        });
      }
      reply.header('access-control-allow-origin', origin);
      reply.header('vary', 'Origin');
      reply.header('access-control-allow-methods', 'GET,POST,PUT,OPTIONS');
      reply.header('access-control-allow-headers', 'content-type');
      reply.header('access-control-max-age', '600');
    }
  });

  server.options('/*', async (_request, reply) => {
    return reply.status(204).send();
  });

  server.get('/health', { schema: HEALTH_ROUTE_SCHEMA }, async () => ({ status: 'ok' as const }));

  server.get('/ready', { schema: READY_ROUTE_SCHEMA }, async () => {
    const [databaseReady, rpcReady] = await Promise.all([
      options.repository.checkHealth(),
      options.validator.checkHealth(),
    ]);
    if (!databaseReady || !rpcReady) {
      throw new ApiError({
        code: 'SERVICE_NOT_READY',
        message: 'The API is waiting for required dependencies.',
        statusCode: 503,
        retryable: true,
        details: {
          database: databaseReady ? 'ready' : 'unavailable',
          rpc: rpcReady ? 'ready' : 'unavailable',
        },
      });
    }
    return { status: 'ready' as const, checks: { database: 'ready', rpc: 'ready' } };
  });

  server.get('/v1/config', { schema: CONFIG_ROUTE_SCHEMA }, async () =>
    publicProtocolConfig(options.config),
  );

  server.get('/v1/offers', { schema: LIST_OFFERS_ROUTE_SCHEMA }, async (request) => {
    readRateLimiter.consume(`offers:list\u0000${request.ip}`);
    const query = ListOffersQuerySchema.parse(request.query);
    return offerService.list({
      chain: query.chain,
      mint: query.mint,
      status: query.status,
      limit: query.limit,
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    });
  });

  server.get('/v1/offers/:offerHash', { schema: OFFER_DETAIL_ROUTE_SCHEMA }, async (request) => {
    readRateLimiter.consume(`offers:detail\u0000${request.ip}`);
    const { offerHash } = OfferHashParameterSchema.parse(request.params);
    return offerService.detail(offerHash);
  });

  server.get('/v1/inbox', { schema: INBOX_ROUTE_SCHEMA }, async (request) => {
    readRateLimiter.consume(`inbox:list\u0000${request.ip}`);
    const query = InboxQuerySchema.parse(request.query);
    return lifecycleService.listInbox({
      address: query.address,
      limit: query.limit,
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    });
  });

  server.get('/v1/assets', { schema: LIST_ASSETS_ROUTE_SCHEMA }, async (request) => {
    readRateLimiter.consume(`assets:list\u0000${request.ip}`);
    const query = ListAssetsQuerySchema.parse(request.query);
    return lifecycleService.listAssets({
      owner: query.owner,
      limit: query.limit,
      ...(query.allowlisted === undefined ? {} : { allowlisted: query.allowlisted }),
      ...(query.collections === undefined ? {} : { collections: query.collections }),
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    });
  });

  server.get(
    '/v1/assets/preferences',
    { schema: LIST_ASSET_PREFERENCES_ROUTE_SCHEMA },
    async (request) => {
      readRateLimiter.consume(`assets:preferences\u0000${request.ip}`);
      const { address } = AssetPreferencesQuerySchema.parse(request.query);
      return lifecycleService.listPreferences(address);
    },
  );

  server.post('/v1/offers', { schema: CREATE_OFFER_ROUTE_SCHEMA }, async (request, reply) => {
    // Cheap ingress quota runs before canonical parsing and Ed25519 verification.
    offerIpRateLimiter.consume(`offers:ip\u0000${request.ip}`);
    const result = await offerService.create(CreateOfferRequestSchema.parse(request.body));
    return reply.status(result.replayed ? 200 : 201).send(result.body);
  });

  server.post(
    '/v1/offers/:offerHash/cancel-observation',
    { schema: CANCEL_OBSERVATION_ROUTE_SCHEMA },
    async (request, reply) => {
      signedWriteIpRateLimiter.consume(`signed-write:ip\u0000${request.ip}`);
      const { offerHash } = OfferHashParameterSchema.parse(request.params);
      const result = await lifecycleService.cancelObservation(
        offerHash,
        CancelObservationRequestSchema.parse(request.body),
      );
      return reply.status(result.replayed ? 200 : 202).send(result.body);
    },
  );

  server.post(
    '/v1/offers/:offerHash/attempts',
    { schema: OFFER_ATTEMPT_ROUTE_SCHEMA },
    async (request, reply) => {
      signedWriteIpRateLimiter.consume(`signed-write:ip\u0000${request.ip}`);
      const { offerHash } = OfferHashParameterSchema.parse(request.params);
      const result = await lifecycleService.recordAttempt(
        offerHash,
        OfferAttemptRequestSchema.parse(request.body),
      );
      return reply.status(result.replayed ? 200 : 202).send(result.body);
    },
  );

  server.put(
    '/v1/assets/:mint/preferences',
    { schema: PUT_ASSET_PREFERENCE_ROUTE_SCHEMA },
    async (request, reply) => {
      signedWriteIpRateLimiter.consume(`signed-write:ip\u0000${request.ip}`);
      const { mint } = MintParameterSchema.parse(request.params);
      const result = await lifecycleService.setPreference(
        mint,
        AssetPreferenceRequestSchema.parse(request.body),
      );
      return reply.status(result.replayed ? 200 : 201).send(result.body);
    },
  );

  server.setNotFoundHandler((request, reply) => {
    const error = new ApiError({
      code: 'ROUTE_NOT_FOUND',
      message: 'The requested API route does not exist.',
      statusCode: 404,
    });
    return reply.status(error.statusCode).send(errorEnvelope(error, request.id));
  });

  server.setErrorHandler((error, request, reply) => {
    const apiError = normalizedError(error);
    if (apiError.statusCode >= 500) {
      request.log.error({ err: error, code: apiError.code }, 'request failed');
    }
    return reply.status(apiError.statusCode).send(errorEnvelope(apiError, request.id));
  });

  return server;
}
