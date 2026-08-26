export const SOLANA_CLIENT_ERROR_CODES = [
  'INVALID_ADDRESS',
  'INVALID_AMOUNT',
  'INVALID_SIGNATURE',
  'INVALID_OFFER_HASH',
  'DOMAIN_MISMATCH',
  'UNSUPPORTED_TOKEN_PROGRAM',
  'MALFORMED_TRANSACTION',
  'ADDRESS_LOOKUP_REQUIRED',
  'ADDRESS_LOOKUP_MISMATCH',
  'TRANSACTION_TOO_LARGE',
  'WRONG_PROGRAM',
  'WRONG_ACCOUNTS',
  'WRONG_AMOUNTS',
  'WRONG_INSTRUCTION_ORDER',
  'INTENT_MISMATCH',
  'USER_CANCELLED',
  'BLOCKHASH_EXPIRED',
  'SIMULATION_FAILED',
  'PROTOCOL_PAUSED',
  'OFFER_EXPIRED',
  'OFFER_CANCELLED',
  'OFFER_FILLED',
  'NONCE_INVALID',
  'DELEGATION_STALE',
  'ALLOWLIST_REJECTED',
  'OWNER_MISMATCH',
  'RPC_ERROR',
  'WALLET_ERROR',
  'UNKNOWN_PROGRAM_ERROR',
] as const;

export type SolanaClientErrorCode = (typeof SOLANA_CLIENT_ERROR_CODES)[number];

export class SolanaClientError extends Error {
  public readonly code: SolanaClientErrorCode;
  public readonly causeValue: unknown;

  public constructor(code: SolanaClientErrorCode, message: string, causeValue?: unknown) {
    super(message, causeValue === undefined ? undefined : { cause: causeValue });
    this.name = 'SolanaClientError';
    this.code = code;
    this.causeValue = causeValue;
  }
}

export const DESK_PROGRAM_ERROR_CODE = {
  protocolPaused: 6000,
  minNonceNotIncreasing: 6009,
  malformedCanonicalOffer: 6010,
  invalidCanonicalDomain: 6011,
  unsupportedCanonicalVersion: 6012,
  wrongCluster: 6018,
  wrongProgram: 6019,
  wrongMaker: 6020,
  invalidEd25519Instruction: 6021,
  signatureMismatch: 6022,
  offerExpired: 6023,
  nonceInvalidated: 6024,
  offerCancelled: 6025,
  offerAlreadyFilled: 6026,
  unauthorizedTaker: 6027,
  unsupportedTokenProgram: 6032,
  wrongTokenOwner: 6038,
  wrongNftAmount: 6039,
  missingDelegate: 6041,
  insufficientDelegatedAmount: 6042,
  wrongUsdcMint: 6043,
  insufficientUsdcBalance: 6044,
  unsupportedNftStandard: 6047,
  assetNotAllowlisted: 6048,
  wrongAllowlistEntry: 6049,
} as const;

const ANCHOR_CODE_BY_NUMBER: Readonly<Record<number, SolanaClientErrorCode>> = {
  6000: 'PROTOCOL_PAUSED',
  6009: 'NONCE_INVALID',
  6010: 'INTENT_MISMATCH',
  6011: 'DOMAIN_MISMATCH',
  6012: 'DOMAIN_MISMATCH',
  6018: 'DOMAIN_MISMATCH',
  6019: 'DOMAIN_MISMATCH',
  6020: 'OWNER_MISMATCH',
  6021: 'INVALID_SIGNATURE',
  6022: 'INVALID_SIGNATURE',
  6023: 'OFFER_EXPIRED',
  6024: 'NONCE_INVALID',
  6025: 'OFFER_CANCELLED',
  6026: 'OFFER_FILLED',
  6027: 'OWNER_MISMATCH',
  6032: 'UNSUPPORTED_TOKEN_PROGRAM',
  6037: 'WRONG_ACCOUNTS',
  6038: 'OWNER_MISMATCH',
  6039: 'WRONG_AMOUNTS',
  6040: 'WRONG_AMOUNTS',
  6041: 'DELEGATION_STALE',
  6042: 'DELEGATION_STALE',
  6043: 'WRONG_ACCOUNTS',
  6044: 'WRONG_AMOUNTS',
  6047: 'UNSUPPORTED_TOKEN_PROGRAM',
  6048: 'ALLOWLIST_REJECTED',
  6049: 'ALLOWLIST_REJECTED',
};

function getErrorMessage(value: unknown): string {
  if (value instanceof Error) return value.message;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function extractProgramErrorNumber(message: string): number | undefined {
  const customHex = /custom program error:\s*0x([0-9a-f]+)/i.exec(message)?.[1];
  if (customHex !== undefined) return Number.parseInt(customHex, 16);
  const anchorDecimal = /(?:Error Number|error_code_number)[:=]\s*(\d+)/i.exec(message)?.[1];
  return anchorDecimal === undefined ? undefined : Number.parseInt(anchorDecimal, 10);
}

/** Maps wallet/RPC/program failures to stable UI-facing codes without leaking raw errors. */
export function mapSolanaError(value: unknown): SolanaClientError {
  if (value instanceof SolanaClientError) return value;

  const message = getErrorMessage(value);
  const lower = message.toLowerCase();
  const programError = extractProgramErrorNumber(message);
  if (programError !== undefined) {
    const mappedCode = ANCHOR_CODE_BY_NUMBER[programError];
    if (mappedCode !== undefined) {
      return new SolanaClientError(mappedCode, 'The settlement program rejected the offer.', value);
    }
    return new SolanaClientError(
      'UNKNOWN_PROGRAM_ERROR',
      'A Solana program rejected the transaction with an unknown error.',
      value,
    );
  }

  if (
    lower.includes('user rejected') ||
    lower.includes('user denied') ||
    lower.includes('rejected the request') ||
    /(?:^|\D)4001(?:\D|$)/.test(message)
  ) {
    return new SolanaClientError('USER_CANCELLED', 'The wallet request was cancelled.', value);
  }
  if (
    lower.includes('block height exceeded') ||
    lower.includes('blockhash not found') ||
    lower.includes('transactionexpired')
  ) {
    return new SolanaClientError(
      'BLOCKHASH_EXPIRED',
      'The transaction blockhash expired. Build and review a fresh transaction.',
      value,
    );
  }
  if (lower.includes('simulation failed') || lower.includes('simulate transaction')) {
    return new SolanaClientError('SIMULATION_FAILED', 'Transaction simulation failed.', value);
  }
  if (
    lower.includes('429') ||
    lower.includes('fetch failed') ||
    lower.includes('network') ||
    lower.includes('rpc')
  ) {
    return new SolanaClientError('RPC_ERROR', 'The Solana RPC request failed.', value);
  }
  return new SolanaClientError('WALLET_ERROR', 'The wallet or transaction request failed.', value);
}
