import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'wxt';

import {
  assertTrustedSignerOriginIsolated,
  trustedSignerExternallyConnectableMatch,
} from './src/bridge/trusted-signer-origin';

const MARKETPLACE_MATCHES = [
  'https://collectorcrypt.com/*',
  'https://www.collectorcrypt.com/*',
  'https://phygitals.com/*',
  'https://www.phygitals.com/*',
] as const;

function originPattern(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.hostname.includes('*')) throw new Error('Wildcard public origins are forbidden');
    const origin = url.origin;
    return `${origin}/*`;
  } catch {
    throw new Error(`Invalid public extension URL: ${raw}`);
  }
}

export default defineConfig({
  manifestVersion: 3,
  modules: ['@wxt-dev/module-react'],
  vite: () => ({ plugins: [tailwindcss()] }),
  manifest: ({ mode }) => {
    const publicOrigins = [
      originPattern(process.env.WXT_PUBLIC_API_URL),
      originPattern(process.env.WXT_PUBLIC_SOLANA_RPC_HTTP),
      mode === 'development' ? 'http://127.0.0.1/*' : null,
      mode === 'development' ? 'http://localhost/*' : null,
    ].filter((value): value is string => value !== null);

    const connectOrigins = publicOrigins.map((pattern) => pattern.slice(0, -2));
    const trustedSignerMatch = trustedSignerExternallyConnectableMatch(
      process.env.WXT_PUBLIC_TRUSTED_SIGNER_ORIGIN,
    );
    assertTrustedSignerOriginIsolated(trustedSignerMatch, publicOrigins);
    return {
      name: process.env.WXT_PUBLIC_PRODUCT_NAME || 'Desk Swap',
      description: 'Atomic Solana swaps for allowlisted vaulted collectibles.',
      version: '0.1.0',
      // Toolbar opening uses sidePanel.open (Chrome 116+), which also covers
      // the older MessageSender documentId/documentLifecycle requirement.
      minimum_chrome_version: '116',
      permissions: [
        'sidePanel',
        'storage',
        'activeTab',
        'scripting',
        ...(trustedSignerMatch === null ? [] : (['webNavigation'] as const)),
        ...(process.env.ENABLE_BROWSER_NOTIFICATIONS === 'true'
          ? (['notifications'] as const)
          : []),
      ],
      host_permissions: [...MARKETPLACE_MATCHES, ...publicOrigins],
      action: { default_title: 'Open Desk Swap' },
      content_security_policy: {
        extension_pages: `script-src 'self'; object-src 'none'; connect-src 'self' ${connectOrigins.join(' ')}`,
      },
      externally_connectable:
        trustedSignerMatch === null ? undefined : { matches: [trustedSignerMatch] },
    };
  },
});

export { MARKETPLACE_MATCHES };
