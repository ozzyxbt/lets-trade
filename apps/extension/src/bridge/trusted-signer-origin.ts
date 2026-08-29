const MARKETPLACE_ORIGINS = new Set([
  'https://collectorcrypt.com',
  'https://www.collectorcrypt.com',
  'https://phygitals.com',
  'https://www.phygitals.com',
]);

/**
 * Returns the only web-origin match that may externally message a configured
 * build. Production/default builds omit the manifest surface entirely.
 */
export function trustedSignerExternallyConnectableMatch(
  rawOrigin: string | undefined,
): string | null {
  if (rawOrigin === undefined || rawOrigin === '') return null;
  let url: URL;
  try {
    url = new URL(rawOrigin);
  } catch {
    throw new Error('Trusted signer origin is not a valid URL');
  }
  if (
    url.protocol !== 'https:' ||
    url.origin !== rawOrigin ||
    url.username !== '' ||
    url.password !== '' ||
    url.hostname.includes('*') ||
    url.pathname !== '/' ||
    url.search !== '' ||
    url.hash !== '' ||
    MARKETPLACE_ORIGINS.has(rawOrigin)
  ) {
    throw new Error('Trusted signer must be a separate exact HTTPS origin');
  }
  return `${rawOrigin}/*`;
}

export function assertTrustedSignerOriginIsolated(
  trustedSignerMatch: string | null,
  publicOriginMatches: readonly string[],
): void {
  if (trustedSignerMatch !== null && publicOriginMatches.includes(trustedSignerMatch)) {
    throw new Error('Trusted signer origin must be isolated from API and RPC origins');
  }
}
