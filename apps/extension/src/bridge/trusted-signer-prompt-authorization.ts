import {
  TRUSTED_SIGNER_RESUME_PATH,
  TrustedSignerDocumentIdentitySchema,
  type TrustedSignerDocumentIdentity,
} from '@desk/wallet-transport';

type FrameObservation = Readonly<{
  url: string;
  documentId: string;
  documentLifecycle: string;
  errorOccurred: boolean;
  frameType: string;
  parentDocumentId?: string | undefined;
  parentFrameId: number;
}>;

type TabObservation = Readonly<{
  id?: number | undefined;
  active?: boolean | undefined;
  discarded?: boolean | undefined;
  windowId?: number | undefined;
}>;

type WindowObservation = Readonly<{
  id?: number | undefined;
  focused: boolean;
  state?: string | undefined;
  tabs?: readonly TabObservation[] | undefined;
}>;

export interface TrustedSignerPromptBrowserApi {
  getFrame(
    input: Readonly<{ tabId: number; frameId: 0; documentId: string }>,
  ): Promise<FrameObservation | null>;
  getTab(tabId: number): Promise<TabObservation>;
  getLastFocusedWindow(input: Readonly<{ populate: true }>): Promise<WindowObservation>;
}

export type TrustedSignerPromptMarketplaceDocument = Readonly<{
  tabId: number;
  origin: string;
  routeKey: string;
  documentId: string;
}>;

function canonicalRouteKey(rawUrl: string): string {
  const url = new URL(rawUrl);
  return url.origin + url.pathname + url.search;
}

function assertTopLevelActiveDocument(
  frame: FrameObservation | null,
  expected: Readonly<{
    documentId: string;
    origin: string;
    routeKey?: string;
    pathname?: string;
    exactUrl?: string;
  }>,
): void {
  if (
    frame === null ||
    frame.documentId !== expected.documentId ||
    frame.documentLifecycle !== 'active' ||
    frame.errorOccurred ||
    frame.frameType !== 'outermost_frame' ||
    frame.parentFrameId !== -1 ||
    frame.parentDocumentId !== undefined
  ) {
    throw new Error('Trusted signer prompt document is no longer the exact active top-level frame');
  }
  const url = new URL(frame.url);
  if (
    url.origin !== expected.origin ||
    (expected.routeKey !== undefined && canonicalRouteKey(frame.url) !== expected.routeKey) ||
    (expected.pathname !== undefined &&
      (url.pathname !== expected.pathname || url.search !== '')) ||
    (expected.exactUrl !== undefined &&
      (frame.url !== expected.exactUrl || url.search !== '' || url.hash !== ''))
  ) {
    throw new Error('Trusted signer prompt document route changed');
  }
}

/**
 * Final browser-owned document/visibility proof immediately before the
 * coordinator persists PROMPT_STARTED and releases its one permitted ACK.
 * The reviewed marketplace document may be inactive while the signer is
 * visible, but both exact top-level document IDs must still exist.
 */
export async function assertTrustedSignerPromptBrowserAuthorization(input: {
  browser: TrustedSignerPromptBrowserApi;
  marketplace: TrustedSignerPromptMarketplaceDocument;
  signerDocument: TrustedSignerDocumentIdentity;
  expectedSignerTabId: number;
}): Promise<void> {
  const signerDocument = TrustedSignerDocumentIdentitySchema.parse(input.signerDocument);
  if (
    !Number.isSafeInteger(input.marketplace.tabId) ||
    input.marketplace.tabId < 0 ||
    !Number.isSafeInteger(input.expectedSignerTabId) ||
    input.expectedSignerTabId < 0 ||
    signerDocument.tabId !== input.expectedSignerTabId ||
    signerDocument.frameId !== 0 ||
    signerDocument.pathname !== TRUSTED_SIGNER_RESUME_PATH
  ) {
    throw new Error('Trusted signer prompt browser binding is invalid');
  }

  const marketplaceFrame = await input.browser.getFrame({
    tabId: input.marketplace.tabId,
    frameId: 0,
    documentId: input.marketplace.documentId,
  });
  assertTopLevelActiveDocument(marketplaceFrame, {
    documentId: input.marketplace.documentId,
    origin: input.marketplace.origin,
    routeKey: input.marketplace.routeKey,
  });
  const marketplaceTab = await input.browser.getTab(input.marketplace.tabId);
  if (
    marketplaceTab.id !== input.marketplace.tabId ||
    marketplaceTab.discarded === true ||
    marketplaceTab.active === true
  ) {
    throw new Error('Reviewed marketplace tab is unavailable or unexpectedly active');
  }

  const signerFrame = await input.browser.getFrame({
    tabId: signerDocument.tabId,
    frameId: 0,
    documentId: signerDocument.documentId,
  });
  assertTopLevelActiveDocument(signerFrame, {
    documentId: signerDocument.documentId,
    origin: signerDocument.origin,
    pathname: TRUSTED_SIGNER_RESUME_PATH,
    exactUrl: `${signerDocument.origin}${TRUSTED_SIGNER_RESUME_PATH}`,
  });

  // Keep this as the final browser await. Its populated tabs prove the signer
  // is the one visible active tab in the focused, non-minimized window.
  const focusedWindow = await input.browser.getLastFocusedWindow({ populate: true });
  const activeTabs = (focusedWindow.tabs ?? []).filter((tab) => tab.active === true);
  const activeSignerTab = activeTabs[0];
  if (
    focusedWindow.id === undefined ||
    !focusedWindow.focused ||
    focusedWindow.state === 'minimized' ||
    activeTabs.length !== 1 ||
    activeSignerTab?.id !== signerDocument.tabId ||
    activeSignerTab.windowId !== focusedWindow.id ||
    activeSignerTab.discarded === true
  ) {
    throw new Error('Trusted signer tab is not the active visible top-level document');
  }
}
