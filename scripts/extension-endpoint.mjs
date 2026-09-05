/** Keep request paths separate from the origins used for extension permissions. */
export function parseExtensionEndpoint(name, raw, target) {
  const fail = (message) => {
    throw new Error(`Extension packaging refused: ${name} ${message}`);
  };
  if (!raw) fail(`is required for ${target}`);
  let url;
  try {
    url = new URL(raw);
  } catch {
    fail('must be a valid HTTP(S) URL');
  }
  if (url.username || url.password || url.hostname.includes('*') || url.search || url.hash) {
    fail('must not contain credentials, wildcards, query parameters, or a fragment');
  }
  if (target === 'devnet' && url.protocol !== 'https:') {
    fail('must use HTTPS for devnet packaging');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    fail('must use HTTP(S)');
  }
  return { endpoint: url.href, origin: url.origin };
}
