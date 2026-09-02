export const TRUSTED_SIGNER_PATH = '/extension-wallet/v1/' as const;
export const TRUSTED_SIGNER_RESUME_PATH = '/extension-wallet/v1/resume/' as const;

export const SIGNER_META_CSP =
  "default-src 'none'; script-src 'self'; script-src-attr 'none'; style-src 'self'; img-src 'none'; font-src 'none'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; worker-src 'none'; manifest-src 'none'";

export const SIGNER_HEADER_CSP = `${SIGNER_META_CSP}; frame-ancestors 'none'`;

export const SIGNER_SECURITY_HEADERS = Object.freeze({
  'Cache-Control': 'no-store, max-age=0',
  'Content-Security-Policy': SIGNER_HEADER_CSP,
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Origin-Agent-Cluster': '?1',
  'Permissions-Policy':
    'accelerometer=(), autoplay=(), camera=(), clipboard-read=(), clipboard-write=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()',
  Pragma: 'no-cache',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
} satisfies Readonly<Record<string, string>>);
