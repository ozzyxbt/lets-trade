import type { ZodError } from 'zod';

export type ApiErrorDetails = Readonly<Record<string, unknown>>;

export class ApiError extends Error {
  public readonly code: string;
  public readonly statusCode: number;
  public readonly retryable: boolean;
  public readonly details: ApiErrorDetails;

  public constructor(options: {
    readonly code: string;
    readonly message: string;
    readonly statusCode: number;
    readonly retryable?: boolean;
    readonly details?: ApiErrorDetails;
  }) {
    super(options.message);
    this.name = 'ApiError';
    this.code = options.code;
    this.statusCode = options.statusCode;
    this.retryable = options.retryable ?? false;
    this.details = options.details ?? {};
  }
}

export function invalidRequest(error: ZodError): ApiError {
  return new ApiError({
    code: 'INVALID_REQUEST',
    message: 'The request does not match the API contract.',
    statusCode: 400,
    details: {
      issues: error.issues.map((issue) => ({
        path: issue.path,
        code: issue.code,
        message: issue.message,
      })),
    },
  });
}
