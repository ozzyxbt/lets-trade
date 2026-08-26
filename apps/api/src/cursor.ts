import { z } from 'zod';

import { ApiError } from './errors.js';

const CursorPayloadSchema = z
  .object({
    createdAt: z.string().datetime({ offset: true }),
    offerHash: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

export type ApiOfferCursor = z.infer<typeof CursorPayloadSchema>;

const AssetCursorPayloadSchema = z
  .object({
    updatedAt: z.string().datetime({ offset: true }),
    mint: z.string().min(32).max(44),
  })
  .strict();

export type ApiAssetCursor = z.infer<typeof AssetCursorPayloadSchema>;

export function encodeOfferCursor(cursor: ApiOfferCursor): string {
  return Buffer.from(JSON.stringify(CursorPayloadSchema.parse(cursor)), 'utf8').toString(
    'base64url',
  );
}

export function decodeOfferCursor(value: string): ApiOfferCursor {
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('bad alphabet');
    const bytes = Buffer.from(value, 'base64url');
    if (bytes.toString('base64url') !== value) throw new Error('non-canonical cursor');
    return CursorPayloadSchema.parse(JSON.parse(bytes.toString('utf8')));
  } catch {
    throw new ApiError({
      code: 'INVALID_CURSOR',
      message: 'The pagination cursor is malformed or unsupported.',
      statusCode: 400,
    });
  }
}

export function encodeAssetCursor(cursor: ApiAssetCursor): string {
  return Buffer.from(JSON.stringify(AssetCursorPayloadSchema.parse(cursor)), 'utf8').toString(
    'base64url',
  );
}

export function decodeAssetCursor(value: string): ApiAssetCursor {
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('bad alphabet');
    const bytes = Buffer.from(value, 'base64url');
    if (bytes.toString('base64url') !== value) throw new Error('non-canonical cursor');
    return AssetCursorPayloadSchema.parse(JSON.parse(bytes.toString('utf8')));
  } catch {
    throw new ApiError({
      code: 'INVALID_CURSOR',
      message: 'The pagination cursor is malformed or unsupported.',
      statusCode: 400,
    });
  }
}
