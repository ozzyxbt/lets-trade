import {
  TRUSTED_SIGNER_RESUME_PATH,
  type TrustedSignerDocumentIdentity,
} from '@desk/wallet-transport';
import { describe, expect, it } from 'vitest';

import {
  assertTrustedSignerPromptBrowserAuthorization,
  type TrustedSignerPromptBrowserApi,
} from '../../src/bridge/trusted-signer-prompt-authorization';

const MARKETPLACE_TAB_ID = 7;
const SIGNER_TAB_ID = 9;
const MARKETPLACE_DOCUMENT_ID = 'marketplace-document';
const SIGNER_DOCUMENT_ID = 'signer-document';
const MARKETPLACE_ROUTE = 'https://collectorcrypt.com/assets/solana/example?view=desk';

const signerDocument: TrustedSignerDocumentIdentity = {
  origin: 'https://signer.desk.example',
  pathname: '/extension-wallet/v1/resume/',
  tabId: SIGNER_TAB_ID,
  documentId: SIGNER_DOCUMENT_ID,
  frameId: 0,
  documentLifecycle: 'active',
};

function frame(url: string, documentId: string) {
  return {
    url,
    documentId,
    documentLifecycle: 'active',
    errorOccurred: false,
    frameType: 'outermost_frame',
    parentFrameId: -1,
  } as const;
}

function browser(
  overrides: {
    marketplaceFrame?: ReturnType<typeof frame> | null;
    signerFrame?: ReturnType<typeof frame> | null;
    marketplaceActive?: boolean;
    marketplaceDiscarded?: boolean;
    signerActive?: boolean;
    signerDiscarded?: boolean;
    focused?: boolean;
    state?: string;
  } = {},
): TrustedSignerPromptBrowserApi {
  const marketplaceFrame =
    overrides.marketplaceFrame === undefined
      ? frame(MARKETPLACE_ROUTE, MARKETPLACE_DOCUMENT_ID)
      : overrides.marketplaceFrame;
  const signerFrame =
    overrides.signerFrame === undefined
      ? frame(`https://signer.desk.example${TRUSTED_SIGNER_RESUME_PATH}`, SIGNER_DOCUMENT_ID)
      : overrides.signerFrame;
  return {
    getFrame: async ({ tabId }) => (tabId === MARKETPLACE_TAB_ID ? marketplaceFrame : signerFrame),
    getTab: async () => ({
      id: MARKETPLACE_TAB_ID,
      active: overrides.marketplaceActive ?? false,
      discarded: overrides.marketplaceDiscarded ?? false,
      windowId: 3,
    }),
    getLastFocusedWindow: async () => ({
      id: 4,
      focused: overrides.focused ?? true,
      state: overrides.state ?? 'normal',
      tabs: [
        {
          id: SIGNER_TAB_ID,
          active: overrides.signerActive ?? true,
          discarded: overrides.signerDiscarded ?? false,
          windowId: 4,
        },
      ],
    }),
  };
}

async function authorize(api = browser()): Promise<void> {
  await assertTrustedSignerPromptBrowserAuthorization({
    browser: api,
    marketplace: {
      tabId: MARKETPLACE_TAB_ID,
      origin: 'https://collectorcrypt.com',
      routeKey: MARKETPLACE_ROUTE,
      documentId: MARKETPLACE_DOCUMENT_ID,
    },
    signerDocument,
    expectedSignerTabId: SIGNER_TAB_ID,
  });
}

describe('provider-time trusted signer browser authorization', () => {
  it('accepts one exact inactive marketplace document and scrubbed visible signer document', async () => {
    await expect(authorize()).resolves.toBeUndefined();
  });

  it.each([
    ['missing marketplace document', { marketplaceFrame: null }],
    [
      'reloaded marketplace document',
      { marketplaceFrame: frame(MARKETPLACE_ROUTE, 'new-marketplace-document') },
    ],
    [
      'changed marketplace route',
      {
        marketplaceFrame: frame(
          'https://collectorcrypt.com/assets/solana/other',
          MARKETPLACE_DOCUMENT_ID,
        ),
      },
    ],
    ['discarded marketplace tab', { marketplaceDiscarded: true }],
    ['unexpected active marketplace tab', { marketplaceActive: true }],
    ['missing signer document', { signerFrame: null }],
    [
      'reloaded signer document',
      {
        signerFrame: frame(
          'https://signer.desk.example/extension-wallet/v1/resume/',
          'new-signer-document',
        ),
      },
    ],
    [
      'navigated signer document',
      { signerFrame: frame('https://signer.desk.example/other', SIGNER_DOCUMENT_ID) },
    ],
    [
      'signer URL with old launch fragment',
      {
        signerFrame: frame(
          `https://signer.desk.example${TRUSTED_SIGNER_RESUME_PATH}#extension=${'a'.repeat(32)}&resume=${'a'.repeat(64)}`,
          SIGNER_DOCUMENT_ID,
        ),
      },
    ],
    [
      'signer URL with leaked hash',
      {
        signerFrame: frame(
          `https://signer.desk.example${TRUSTED_SIGNER_RESUME_PATH}#redacted`,
          SIGNER_DOCUMENT_ID,
        ),
      },
    ],
    [
      'signer URL with empty hash delimiter',
      {
        signerFrame: frame(
          `https://signer.desk.example${TRUSTED_SIGNER_RESUME_PATH}#`,
          SIGNER_DOCUMENT_ID,
        ),
      },
    ],
    [
      'signer URL with query',
      {
        signerFrame: frame(
          `https://signer.desk.example${TRUSTED_SIGNER_RESUME_PATH}?request=leak`,
          SIGNER_DOCUMENT_ID,
        ),
      },
    ],
    [
      'signer URL with empty query delimiter',
      {
        signerFrame: frame(
          `https://signer.desk.example${TRUSTED_SIGNER_RESUME_PATH}?`,
          SIGNER_DOCUMENT_ID,
        ),
      },
    ],
    ['inactive signer tab', { signerActive: false }],
    ['discarded signer tab', { signerDiscarded: true }],
    ['unfocused signer window', { focused: false }],
    ['minimized signer window', { state: 'minimized' }],
  ] as const)('rejects %s', async (_label, overrides) => {
    await expect(authorize(browser(overrides))).rejects.toThrow();
  });

  it('rejects a signer document from a different tab before browser reads', async () => {
    let reads = 0;
    const api = browser();
    await expect(
      assertTrustedSignerPromptBrowserAuthorization({
        browser: {
          getFrame: async (input) => {
            reads += 1;
            return api.getFrame(input);
          },
          getTab: api.getTab,
          getLastFocusedWindow: api.getLastFocusedWindow,
        },
        marketplace: {
          tabId: MARKETPLACE_TAB_ID,
          origin: 'https://collectorcrypt.com',
          routeKey: MARKETPLACE_ROUTE,
          documentId: MARKETPLACE_DOCUMENT_ID,
        },
        signerDocument,
        expectedSignerTabId: 10,
      }),
    ).rejects.toThrow();
    expect(reads).toBe(0);
  });
});
