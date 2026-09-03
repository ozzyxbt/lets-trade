import { z } from 'zod';
import { base64ToBytes, decodeCanonicalOffer } from '@desk/domain';
import {
  getTransactionOrchestrationAction,
  parseAddressLookupTableLifecycleState,
  reconcileAddressLookupTableLifecycle,
  toPublicKey,
} from '@desk/solana-client';

import { isSolanaPublicKey, settlementCapability } from '../src/adapters';
import type { PageAssetContext } from '../src/adapters/types';
import {
  authenticatedDocumentFromTrustedDocumentId,
  type AuthenticatedDocumentBinding,
} from '../src/bridge/authenticated-document';
import { claimAuthenticatedWalletPromptUse } from '../src/bridge/authenticated-wallet-session-prompt-authorization';
import {
  AuthenticatedWalletSessionCoordinator,
  type AuthenticatedWalletSessionPrelaunchSnapshot,
} from '../src/bridge/authenticated-wallet-session';
import {
  AuthenticatedWalletSessionStore,
  restrictAuthenticatedWalletSessionStorage,
} from '../src/bridge/authenticated-wallet-session-store';
import {
  invokeTrustedWalletTransport,
  TRUSTED_WALLET_TRANSPORT_AVAILABLE,
} from '../src/bridge/wallet-transport-policy';
import { installTrustedSignerRuntime } from '../src/bridge/trusted-signer-runtime';
import type { TrustedSignerPromptStartedAuthorizer } from '../src/bridge/trusted-signer-runtime';
import { TrustedSignerHandoffController } from '../src/bridge/trusted-signer-handoff';
import { assertTrustedSignerPromptBrowserAuthorization } from '../src/bridge/trusted-signer-prompt-authorization';
import {
  reviewedMessageAllowsPausedProtocol,
  validateReviewedApiIntentSigningCommand,
  validateReviewedOfferSigningCommand,
  type ReviewedApiIntentSigningCommand,
  type ReviewedOfferSigningCommand,
  type ValidatedReviewedMessage,
} from '../src/bridge/reviewed-message-signing';
import {
  P0_SAFE_MAX_GIVE_NFTS,
  validateSignedReviewedTransactionCommand,
  validateReviewedTransactionCommand,
  type ReviewedTransactionCommand,
} from '../src/bridge/reviewed-signing';
import {
  assertWalletPreservedTransaction,
  assertWalletSignatureAuthentic,
} from '../src/bridge/transaction-integrity';
import {
  isTrustedSidePanelSender,
  sidePanelInstanceKey,
  WalletContextBindingSchema,
  type WalletContextBinding,
} from '../src/bridge/wallet-session';
import { checkClassicNftOwnership } from '../src/lib/solana-rpc';
import { getProtocolConfig } from '../src/lib/api';
import { assertFinalizedReviewedActionState } from '../src/lib/reviewed-action-state';
import { loadFinalizedMakerOfferReadiness } from '../src/features/compose/finalized-preflight';
import {
  getFinalizedAddressLookupTableObservation,
  getFinalizedChainDomainObservation,
  getFinalizedSignatureObservation,
} from '../src/lib/transaction-rpc';
import { RuntimeMessageSchema, type PageAssetCandidateMessage } from '../src/messaging/runtime';
import {
  MAX_REVIEWED_MESSAGE_WORKFLOW_TTL_MS,
  ReviewedMessageSigningCoordinator,
  ReviewedMessageWorkflowStore,
  reviewedMessageSigningId,
} from '../src/transactions/reviewed-message-workflow';
import { TransactionWorkflowExecutor } from '../src/transactions/workflow-execution';
import { authenticatePersistedReviewedTransaction } from '../src/transactions/workflow-authentication';
import { TransactionWorkflowStore } from '../src/transactions/workflow-store';
import { projectPublicTransactionWorkflow } from '../src/transactions/workflow-public';
import {
  matchesActiveReviewedRecoveryRoute,
  matchesReviewedWorkflowHistoricalDocument,
  matchesReviewedWorkflowRouteAndSigner,
} from '../src/transactions/workflow-prerequisite';

const ALLOWED_ORIGINS = new Set([
  'https://collectorcrypt.com',
  'https://www.collectorcrypt.com',
  'https://phygitals.com',
  'https://www.phygitals.com',
]);
const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
// Deliberately literal and fail-closed until localnet/e2e/audit gates are complete.
const ECONOMIC_ACTIONS_ENABLED = false as const;

type RpcVerification =
  | {
      ok: true;
      accountOwnerProgram: string;
      accountKind: 'mint' | 'program_account';
      detectedStandard: PageAssetContext['standardHint'];
      checkedAt: string;
    }
  | { ok: false; reasonCode: string };

type StoredContext = PageAssetContext & {
  rpc: Extract<RpcVerification, { ok: true }>;
  economicActionsEnabled: false;
  disabledReason: string;
};

type TabState = {
  channelId: string;
  documentId: string | null;
  expectedOrigin: string;
  routeKey: string;
  context: StoredContext | null;
};

type OwnershipCheckResponse = {
  owned: boolean;
  reasonCode: string;
  checkedSlot: string | null;
};

const tabStates = new Map<number, TabState>();
const mainWorldInstallations = new Map<number, Promise<void>>();

function randomChannelId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function routeKey(href: string): string {
  const url = new URL(href);
  return `${url.origin}${url.pathname}${url.search}`;
}

function installRouteWatcher(channelId: string, expectedOrigin: string): void {
  type RouteWatcherState = { update(channel: string, origin: string): void };
  const key = '__deskRouteWatcherV1';
  const host = window as unknown as Window & {
    __deskRouteWatcherV1?: RouteWatcherState;
  };
  const current = host.__deskRouteWatcherV1;
  if (current && typeof current.update === 'function') {
    current.update(channelId, expectedOrigin);
    return;
  }

  let channel = channelId;
  let origin = expectedOrigin;
  const notify = () => {
    if (location.origin !== origin) return;
    window.postMessage(
      {
        protocol: 'desk-route-watcher',
        version: 1,
        channelId: channel,
        href: location.href,
      },
      origin,
    );
  };
  const originalPushState = history.pushState.bind(history);
  const originalReplaceState = history.replaceState.bind(history);
  history.pushState = (...args) => {
    originalPushState(...args);
    queueMicrotask(notify);
  };
  history.replaceState = (...args) => {
    originalReplaceState(...args);
    queueMicrotask(notify);
  };
  window.addEventListener('popstate', notify);
  Object.defineProperty(host, key, {
    configurable: false,
    enumerable: false,
    value: {
      update(nextChannel: string, nextOrigin: string) {
        channel = nextChannel;
        origin = nextOrigin;
      },
    },
  });
}

async function installMainWorld(tabId: number, channelId: string, origin: string): Promise<void> {
  const target = { tabId, allFrames: false };
  await chrome.scripting.executeScript({
    target,
    world: 'MAIN',
    func: installRouteWatcher,
    args: [channelId, origin],
  });
}

async function installMainWorldSerially(
  tabId: number,
  channelId: string,
  origin: string,
): Promise<void> {
  const previous = mainWorldInstallations.get(tabId) ?? Promise.resolve();
  const installation = previous
    .catch(() => {
      // A later navigation still needs a chance to install after an earlier
      // document disappeared mid-injection.
    })
    .then(() => installMainWorld(tabId, channelId, origin));
  mainWorldInstallations.set(tabId, installation);
  try {
    await installation;
  } finally {
    if (mainWorldInstallations.get(tabId) === installation) {
      mainWorldInstallations.delete(tabId);
    }
  }
}

const RpcAccountSchema = z
  .object({
    jsonrpc: z.literal('2.0'),
    result: z
      .object({
        value: z
          .object({
            executable: z.boolean(),
            owner: z.string(),
            data: z.unknown(),
          })
          .nullable(),
      })
      .passthrough(),
  })
  .passthrough();

async function verifySolanaAccount(
  mint: string,
  hint: PageAssetContext['standardHint'],
): Promise<RpcVerification> {
  if (!isSolanaPublicKey(mint)) return { ok: false, reasonCode: 'INVALID_MINT' };
  const rpcUrl = import.meta.env.WXT_PUBLIC_SOLANA_RPC_HTTP;
  if (!rpcUrl) return { ok: false, reasonCode: 'RPC_NOT_CONFIGURED' };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    const response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: crypto.randomUUID(),
        method: 'getAccountInfo',
        params: [mint, { encoding: 'jsonParsed', commitment: 'confirmed' }],
      }),
      signal: controller.signal,
    });
    if (!response.ok) return { ok: false, reasonCode: 'RPC_HTTP_ERROR' };
    const parsed = RpcAccountSchema.safeParse(await response.json());
    if (!parsed.success || !parsed.data.result.value) {
      return { ok: false, reasonCode: 'ACCOUNT_NOT_FOUND' };
    }
    const account = parsed.data.result.value;
    if (account.executable) return { ok: false, reasonCode: 'EXECUTABLE_ACCOUNT' };

    const isTokenMint =
      account.owner === TOKEN_PROGRAM_ID || account.owner === TOKEN_2022_PROGRAM_ID;
    if (isTokenMint) {
      const data = account.data as {
        parsed?: { type?: unknown; info?: { decimals?: unknown; supply?: unknown } };
      };
      if (
        data?.parsed?.type !== 'mint' ||
        data.parsed.info?.decimals !== 0 ||
        data.parsed.info?.supply !== '1'
      ) {
        return { ok: false, reasonCode: 'NOT_NONFUNGIBLE_MINT' };
      }
      const detectedStandard =
        account.owner === TOKEN_PROGRAM_ID ? 'classic_nft' : 'token_2022_nft';
      if (hint !== 'unknown' && hint !== detectedStandard) {
        return { ok: false, reasonCode: 'STANDARD_CONFLICT' };
      }
      return {
        ok: true,
        accountOwnerProgram: account.owner,
        accountKind: 'mint',
        detectedStandard,
        checkedAt: new Date().toISOString(),
      };
    }

    if (!['core_nft', 'cnft', 'pnft'].includes(hint)) {
      return { ok: false, reasonCode: 'UNSUPPORTED_ACCOUNT_OWNER' };
    }
    return {
      ok: true,
      accountOwnerProgram: account.owner,
      accountKind: 'program_account',
      detectedStandard: hint,
      checkedAt: new Date().toISOString(),
    };
  } catch {
    return { ok: false, reasonCode: 'RPC_UNAVAILABLE' };
  } finally {
    clearTimeout(timer);
  }
}

async function setPanel(tabId: number, enabled: boolean): Promise<void> {
  await chrome.sidePanel.setOptions({ tabId, enabled, path: 'sidepanel.html' });
}

async function initializeTab(
  tabId: number,
  documentId: string | null,
  origin: string,
  href: string,
): Promise<{ ok: true; channelId: string; expectedOrigin: string }> {
  if (!ALLOWED_ORIGINS.has(origin) || new URL(href).origin !== origin) {
    throw new Error('Page origin is not allowlisted');
  }
  const state: TabState = {
    channelId: randomChannelId(),
    documentId,
    expectedOrigin: origin,
    routeKey: routeKey(href),
    context: null,
  };
  tabStates.set(tabId, state);
  await setPanel(tabId, true);
  await installMainWorldSerially(tabId, state.channelId, origin);
  return { ok: true, channelId: state.channelId, expectedOrigin: origin };
}

async function acceptCandidate(
  tabId: number,
  message: PageAssetCandidateMessage,
): Promise<{ ok: boolean; reasonCode?: string }> {
  const state = tabStates.get(tabId);
  if (!state || state.channelId !== message.channelId || state.routeKey !== message.routeKey) {
    return { ok: false, reasonCode: 'STALE_TAB_CONTEXT' };
  }
  const verification = await verifySolanaAccount(
    message.candidate.mint,
    message.candidate.standardHint,
  );
  if (!verification.ok) {
    state.context = null;
    return { ok: false, reasonCode: verification.reasonCode };
  }

  const standardHint = verification.detectedStandard;
  const capability = settlementCapability(standardHint);
  state.context = {
    tabId,
    marketplace: message.candidate.marketplace,
    canonicalUrl: message.candidate.canonicalUrl,
    mint: message.candidate.mint,
    routeKey: message.routeKey,
    confidence: 'high',
    standardHint,
    evidence: message.candidate.evidence,
    detectedAt: new Date().toISOString(),
    rpc: verification,
    economicActionsEnabled: false,
    disabledReason: capability.selectable ? 'ALLOWLIST_VERIFICATION_REQUIRED' : capability.reason,
  };
  return { ok: true };
}

async function activeTabId(): Promise<number | null> {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return typeof tab?.id === 'number' ? tab.id : null;
}

function commandError(code: string, message: string, retryable = false): unknown {
  return {
    ok: false,
    error: { code, message, userCancelled: code === 'USER_CANCELLED', retryable },
  };
}

class WalletBoundaryError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = 'WalletBoundaryError';
    this.code = code;
    this.retryable = retryable;
  }
}

function walletBoundaryFailure(error: unknown): unknown {
  if (error instanceof WalletBoundaryError) {
    return commandError(error.code, error.message, error.retryable);
  }
  if (error instanceof Error && typeof Reflect.get(error, 'code') === 'string') {
    return commandError(String(Reflect.get(error, 'code')), error.message);
  }
  return commandError(
    'WALLET_BOUNDARY_FAILED',
    error instanceof Error ? error.message : 'The trusted wallet boundary failed closed.',
  );
}

function configuredWalletChain(): WalletContextBinding['chain'] {
  const cluster = import.meta.env.WXT_PUBLIC_SOLANA_CLUSTER;
  if (cluster !== 'localnet' && cluster !== 'devnet') {
    throw new WalletBoundaryError(
      'CLUSTER_CONFIG_MISMATCH',
      'This extension build has no supported Solana cluster configuration.',
    );
  }
  return cluster === 'localnet' ? 'solana:localnet' : 'solana:devnet';
}

async function assertActiveWalletBinding(
  rawBinding: WalletContextBinding,
  expectedDocument?: AuthenticatedDocumentBinding,
): Promise<TabState> {
  const binding = WalletContextBindingSchema.parse(rawBinding);
  // Use one browser await, then read the current in-memory document state.
  // This avoids validating a stale TabState while a reload/active-tab switch
  // is processed between separate query/get awaits.
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab?.id !== binding.tabId) {
    throw new WalletBoundaryError(
      'TAB_CHANGED',
      'The active tab changed. Start the wallet action again from the reviewed page.',
    );
  }
  const state = tabStates.get(binding.tabId);
  if (!state?.context) {
    throw new WalletBoundaryError(
      'NO_ACTIVE_ASSET',
      'The active asset context is no longer available.',
    );
  }
  if (
    expectedDocument !== undefined &&
    (state.documentId !== expectedDocument.documentId ||
      state.documentId !== expectedDocument.documentEpoch)
  ) {
    throw new WalletBoundaryError(
      'DOCUMENT_CHANGED',
      'The active page document changed. Start the wallet action again.',
    );
  }
  if (!tab.url) {
    throw new WalletBoundaryError('TAB_URL_UNAVAILABLE', 'The active tab URL is unavailable.');
  }
  let currentOrigin: string;
  let currentRouteKey: string;
  try {
    currentOrigin = new URL(tab.url).origin;
    currentRouteKey = routeKey(tab.url);
  } catch {
    throw new WalletBoundaryError('TAB_URL_INVALID', 'The active tab URL is not valid.');
  }
  if (
    state.expectedOrigin !== binding.origin ||
    currentOrigin !== binding.origin ||
    state.routeKey !== binding.routeKey ||
    state.context.routeKey !== binding.routeKey ||
    currentRouteKey !== binding.routeKey ||
    state.context.mint !== binding.targetMint
  ) {
    throw new WalletBoundaryError(
      'ROUTE_CHANGED',
      'The active origin, route, or mint changed. Start the wallet action again.',
    );
  }
  if (binding.chain !== configuredWalletChain()) {
    throw new WalletBoundaryError(
      'CLUSTER_CONFIG_MISMATCH',
      "The reviewed wallet action does not target this extension build's Solana cluster.",
    );
  }
  return state;
}

function captureAuthenticatedDocument(state: TabState): AuthenticatedDocumentBinding {
  if (state.documentId === null || state.documentId.length === 0) {
    throw new WalletBoundaryError(
      'DOCUMENT_ID_UNAVAILABLE',
      'Economic reviewed actions require an authenticated extension document identity.',
    );
  }
  return authenticatedDocumentFromTrustedDocumentId(state.documentId);
}

async function handleOwnershipCheck(address: string): Promise<OwnershipCheckResponse> {
  const tabId = await activeTabId();
  const context = tabId === null ? null : tabStates.get(tabId)?.context;
  if (!context) {
    return { owned: false, reasonCode: 'NO_ACTIVE_ASSET', checkedSlot: null };
  }
  if (context.standardHint !== 'classic_nft') {
    return { owned: false, reasonCode: 'UNSUPPORTED_TOKEN_STANDARD', checkedSlot: null };
  }
  return handleOwnershipCheckForMint(address, context.mint);
}

async function handleOwnershipCheckForMint(
  address: string,
  mint: string,
): Promise<OwnershipCheckResponse> {
  const rpcUrl = import.meta.env.WXT_PUBLIC_SOLANA_RPC_HTTP;
  if (!rpcUrl) {
    return { owned: false, reasonCode: 'RPC_NOT_CONFIGURED', checkedSlot: null };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    return await checkClassicNftOwnership({
      rpcUrl,
      walletAddress: address,
      mint,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

type ReviewedPageCommand = Readonly<{
  tabId: number;
  origin: string;
  routeKey: string;
  targetMint: string;
  chain: WalletContextBinding['chain'];
  address: string;
}>;

async function assertReviewedPageBinding(
  command: ReviewedPageCommand,
  expectedDocument?: AuthenticatedDocumentBinding,
): Promise<{
  binding: WalletContextBinding;
  state: TabState;
  authenticatedDocument: AuthenticatedDocumentBinding;
}> {
  const binding = WalletContextBindingSchema.parse({
    tabId: command.tabId,
    origin: command.origin,
    routeKey: command.routeKey,
    targetMint: command.targetMint,
    chain: command.chain,
  });
  const state = await assertActiveWalletBinding(binding, expectedDocument);
  return { binding, state, authenticatedDocument: captureAuthenticatedDocument(state) };
}

async function assertReviewedRouteBinding(
  command: ReviewedPageCommand,
): Promise<{ binding: WalletContextBinding; state: TabState }> {
  // Read-only recovery may intentionally cross a same-route reload or a
  // browser restore that assigned a new tab ID. Match the currently active
  // allowlisted origin/route/mint/chain, but never use this weaker binding for
  // a wallet prompt, simulation, new send, or resend.
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (typeof tab?.id !== 'number' || !tab.url) {
    throw new WalletBoundaryError(
      'NO_ACTIVE_ASSET',
      'The active asset route is unavailable for reviewed recovery.',
    );
  }
  const state = tabStates.get(tab.id);
  if (!state?.context) {
    throw new WalletBoundaryError(
      'NO_ACTIVE_ASSET',
      'The active asset context is no longer available.',
    );
  }
  let currentOrigin: string;
  let currentRouteKey: string;
  try {
    currentOrigin = new URL(tab.url).origin;
    currentRouteKey = routeKey(tab.url);
  } catch {
    throw new WalletBoundaryError('TAB_URL_INVALID', 'The active tab URL is not valid.');
  }
  const configuredChain = configuredWalletChain();
  if (
    state.expectedOrigin !== currentOrigin ||
    state.routeKey !== currentRouteKey ||
    state.context.routeKey !== currentRouteKey ||
    !matchesActiveReviewedRecoveryRoute(command, {
      tabId: tab.id,
      origin: currentOrigin,
      routeKey: currentRouteKey,
      targetMint: state.context.mint,
      chain: configuredChain,
    })
  ) {
    throw new WalletBoundaryError(
      'ROUTE_CHANGED',
      'The active origin, route, or mint differs from the reviewed recovery record.',
    );
  }
  const binding = WalletContextBindingSchema.parse({
    tabId: tab.id,
    origin: command.origin,
    routeKey: command.routeKey,
    targetMint: command.targetMint,
    chain: configuredChain,
  });
  return { binding, state };
}

async function assertTrustedWalletTransportReviewedPage(
  command: ReviewedPageCommand,
  expectedDocument?: AuthenticatedDocumentBinding,
): Promise<{
  binding: WalletContextBinding;
  state: TabState;
  authenticatedDocument: AuthenticatedDocumentBinding;
}> {
  const reviewedPage = await assertReviewedPageBinding(command, expectedDocument);
  if (!TRUSTED_WALLET_TRANSPORT_AVAILABLE) {
    throw new WalletBoundaryError(
      'TRUSTED_WALLET_TRANSPORT_REQUIRED',
      'Wallet authority requires an extension-controlled trusted signer origin.',
    );
  }
  return reviewedPage;
}

async function requireAuthenticatedReviewedPage(
  command: ReviewedPageCommand,
  expectedDocument: AuthenticatedDocumentBinding | undefined,
  sidePanelDocumentId: string,
): Promise<{
  binding: WalletContextBinding;
  state: TabState;
  authenticatedDocument: AuthenticatedDocumentBinding;
  walletSession: AuthenticatedWalletSessionPrelaunchSnapshot;
}> {
  const reviewedPage = await assertTrustedWalletTransportReviewedPage(command, expectedDocument);
  const sessions = await requireAuthenticatedWalletSessionCoordinator();
  try {
    const walletSession = await sessions.requireActivePrelaunch({
      expectedAddress: command.address,
      binding: reviewedPage.binding,
      authenticatedDocument: reviewedPage.authenticatedDocument,
      sidePanelDocumentId,
      nowMs: Date.now(),
    });
    return { ...reviewedPage, walletSession };
  } catch {
    throw new WalletBoundaryError(
      'AUTHENTICATED_WALLET_REQUIRED',
      'No current exact-bound authenticated wallet session exists for this reviewed page.',
    );
  }
}

function requireSidePanelDocumentId(value: string | null): string {
  if (value === null) {
    throw new WalletBoundaryError(
      'UNTRUSTED_COMMAND_SOURCE',
      'Wallet commands require the authenticated Desk side-panel document.',
    );
  }
  return value;
}

type TrustedSignedTransactionResult = Readonly<{
  address: string;
  signedTransactionBase64: string;
}>;

async function assertReviewedDomainLive(input: {
  programId: string;
  expectedClusterGenesisHash: string;
  canonicalOfferBase64?: string;
  allowPaused: boolean;
}): Promise<number> {
  const rpcUrl = import.meta.env.WXT_PUBLIC_SOLANA_RPC_HTTP;
  const configuredProgramId = import.meta.env.WXT_PUBLIC_PROGRAM_ID;
  if (!rpcUrl || !configuredProgramId || configuredProgramId !== input.programId) {
    throw new WalletBoundaryError(
      'PROGRAM_CONFIG_MISMATCH',
      "The reviewed action does not target this extension build's settlement program.",
    );
  }
  const [rpc, api] = await Promise.all([
    getFinalizedChainDomainObservation({ rpcUrl, programId: configuredProgramId }),
    getProtocolConfig(),
  ]);
  const offer =
    input.canonicalOfferBase64 === undefined
      ? null
      : decodeCanonicalOffer(base64ToBytes(input.canonicalOfferBase64));
  const giveNftCount = offer?.give.filter((leg) => leg.type === 'nft').length ?? 0;
  const offerTokenPrograms =
    offer === null
      ? []
      : [...offer.get, ...offer.give]
          .filter((leg) => leg.type === 'nft')
          .map((leg) => leg.tokenProgram);
  const offerUsdcMints =
    offer === null
      ? []
      : [...offer.get, ...offer.give]
          .filter((leg) => leg.type === 'spl_token')
          .map((leg) => leg.mint);
  const tokenProgramsMatch =
    api.allowedTokenPrograms.length === rpc.protocolConfigAllowedTokenPrograms.length &&
    api.allowedTokenPrograms.every(
      (program, index) => program === rpc.protocolConfigAllowedTokenPrograms[index],
    );
  if (
    `solana:${api.cluster}` !== configuredWalletChain() ||
    api.finality !== 'finalized' ||
    api.feeBps !== 0 ||
    api.programId !== configuredProgramId ||
    rpc.programId !== configuredProgramId ||
    api.clusterGenesisHash !== input.expectedClusterGenesisHash ||
    rpc.genesisHash !== input.expectedClusterGenesisHash ||
    rpc.protocolConfigGenesisHash !== input.expectedClusterGenesisHash ||
    (rpc.protocolConfigPaused && !input.allowPaused) ||
    rpc.protocolConfigFeeBps !== 0 ||
    api.usdcMint !== rpc.protocolConfigUsdcMint ||
    !tokenProgramsMatch ||
    offerTokenPrograms.some((program) => !api.allowedTokenPrograms.includes(program)) ||
    offerUsdcMints.some((mint) => mint !== api.usdcMint) ||
    !Number.isInteger(api.maxGiveNfts) ||
    api.maxGiveNfts < 1 ||
    api.maxGiveNfts > P0_SAFE_MAX_GIVE_NFTS ||
    api.maxGiveNfts !== rpc.protocolConfigMaxGiveNfts ||
    giveNftCount > api.maxGiveNfts
  ) {
    throw new WalletBoundaryError(
      'CLUSTER_CONFIG_MISMATCH',
      'Finalized RPC, API config, on-chain ProtocolConfig, and review domain disagree.',
    );
  }
  return rpc.observedSlot;
}

async function handleReviewedTransaction(
  message: ReviewedTransactionCommand,
  expectedDocument: AuthenticatedDocumentBinding,
  onWalletInvocationStarted: () => void,
  assertInvocationReady: () => Promise<void>,
): Promise<unknown> {
  const {
    binding,
    state: initialState,
    authenticatedDocument,
  } = await assertTrustedWalletTransportReviewedPage(message, expectedDocument);

  const rpcUrl = import.meta.env.WXT_PUBLIC_SOLANA_RPC_HTTP;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(message.timeoutMs, 8_000));
  try {
    await validateReviewedTransactionCommand(
      message,
      BigInt(Math.floor(Date.now() / 1_000)),
      rpcUrl ? { rpcUrl, signal: controller.signal } : undefined,
    );
  } finally {
    clearTimeout(timer);
  }
  await assertReviewedDomainLive({
    programId: message.review.programId,
    expectedClusterGenesisHash: message.review.expectedClusterGenesisHash,
    canonicalOfferBase64: message.review.canonicalOfferBase64,
    allowPaused: message.review.action === 'cancel',
  });
  await assertActiveWalletBinding(binding, authenticatedDocument);
  if (!initialState.context?.economicActionsEnabled) {
    return commandError(
      'ECONOMIC_ACTIONS_DISABLED',
      `Signing is disabled for this asset: ${initialState.context?.disabledReason ?? 'UNKNOWN'}.`,
    );
  }
  if (!TRUSTED_WALLET_TRANSPORT_AVAILABLE) {
    return commandError(
      'TRUSTED_WALLET_TRANSPORT_REQUIRED',
      'Economic wallet prompts require an extension-controlled trusted signer origin.',
    );
  }
  // Only the taker accepting an atomic fill must freshly own the target NFT.
  // Maker ALT/create/cancel actions are authorized by the confirmed session
  // payer plus their exact canonical offer/domain review.
  if (message.review.action === 'atomic_fill') {
    const ownership = await handleOwnershipCheck(message.address);
    if (!ownership.owned) {
      return commandError(
        'GET_ASSET_OWNER_MISMATCH',
        'The connected wallet is not the freshly verified owner of the active target NFT.',
      );
    }
  }
  // Nested semantic/domain/ownership reads above can outlive action state or
  // storage. The executor reruns complete finalized action state, exact record
  // CAS, and document/session here, immediately adjacent to the provider call.
  await assertInvocationReady();
  onWalletInvocationStarted();
  const walletResult =
    await invokeTrustedWalletTransport<TrustedSignedTransactionResult>('signTransaction');
  if (walletResult.address !== message.address) {
    throw new WalletBoundaryError(
      'INVALID_WALLET_RESULT',
      'The trusted wallet returned a different reviewed account.',
    );
  }
  const unsignedTransaction = base64ToBytes(message.transactionBase64);
  const signedTransaction = base64ToBytes(walletResult.signedTransactionBase64);
  assertWalletPreservedTransaction({
    unsignedTransaction,
    signedTransaction,
    kind: message.transactionKind,
    expectedSigner: message.address,
  });
  await assertWalletSignatureAuthentic({
    signedTransaction,
    kind: message.transactionKind,
    expectedSigner: message.address,
  });

  // Re-run semantic, frozen-ALT, page, cluster, program, ownership, and
  // authenticated-session checks after the wallet prompt. MAIN-world output is
  // never accepted across a tab, route, document, or chain state transition.
  const postController = new AbortController();
  const postTimer = setTimeout(() => postController.abort(), Math.min(message.timeoutMs, 8_000));
  try {
    await validateSignedReviewedTransactionCommand(
      message,
      signedTransaction,
      BigInt(Math.floor(Date.now() / 1_000)),
      rpcUrl ? { rpcUrl, signal: postController.signal } : undefined,
    );
  } finally {
    clearTimeout(postTimer);
  }
  await assertReviewedDomainLive({
    programId: message.review.programId,
    expectedClusterGenesisHash: message.review.expectedClusterGenesisHash,
    canonicalOfferBase64: message.review.canonicalOfferBase64,
    allowPaused: message.review.action === 'cancel',
  });
  await assertActiveWalletBinding(binding, authenticatedDocument);
  await assertTrustedWalletTransportReviewedPage(message, authenticatedDocument);
  if (message.review.action === 'atomic_fill') {
    const postOwnership = await handleOwnershipCheck(message.address);
    if (!postOwnership.owned) {
      throw new WalletBoundaryError(
        'GET_ASSET_OWNER_MISMATCH',
        'Asset ownership changed during the wallet prompt.',
      );
    }
  }
  return {
    ok: true,
    result: {
      address: message.address,
      signedTransactionBase64: walletResult.signedTransactionBase64,
      transactionKind: message.transactionKind,
      authorization: 'reviewed-trusted-origin',
    },
  };
}

function reviewedMessageWorkflowExpiryMs(
  message: ReviewedOfferSigningCommand | ReviewedApiIntentSigningCommand,
  nowMs: number,
): number {
  const resourceExpiryMs =
    message.type === 'SIGN_REVIEWED_OFFER'
      ? BigInt(decodeCanonicalOffer(base64ToBytes(message.canonicalOfferBase64)).expiryUnix) *
        1_000n
      : BigInt(message.intent.expiresAtUnix) * 1_000n;
  return Number(
    resourceExpiryMs < BigInt(nowMs + MAX_REVIEWED_MESSAGE_WORKFLOW_TTL_MS)
      ? resourceExpiryMs
      : BigInt(nowMs + MAX_REVIEWED_MESSAGE_WORKFLOW_TTL_MS),
  );
}

async function handleReviewedMessageSigning(
  message: ReviewedOfferSigningCommand | ReviewedApiIntentSigningCommand,
  sidePanelDocumentId: string,
): Promise<unknown> {
  const { authenticatedDocument } = await assertReviewedPageBinding(message);
  const validated: ValidatedReviewedMessage & { offerHash?: string; intent?: unknown } =
    message.type === 'SIGN_REVIEWED_OFFER'
      ? await validateReviewedOfferSigningCommand(message)
      : await validateReviewedApiIntentSigningCommand(message);
  const nowMs = Date.now();
  const expiresAtMs = reviewedMessageWorkflowExpiryMs(message, nowMs);
  const signingId = reviewedMessageSigningId(message, validated);
  const coordinator = getReviewedMessageSigningCoordinator();
  const existing = await reviewedMessageWorkflowStore.get(signingId);

  const assertLivePrerequisites = async (
    expectedDocument: AuthenticatedDocumentBinding,
  ): Promise<void> =>
    assertReviewedMessageProviderPrerequisites(message, validated, expectedDocument);
  const assertPostPrompt = async (): Promise<ValidatedReviewedMessage> => {
    const postValidated =
      message.type === 'SIGN_REVIEWED_OFFER'
        ? await validateReviewedOfferSigningCommand(message)
        : await validateReviewedApiIntentSigningCommand(message);
    await assertLivePrerequisites(authenticatedDocument);
    // Pull recovery never invokes a provider, but it is still bound to the
    // exact reviewed marketplace document immediately before persistence.
    await assertReviewedPageBinding(message, authenticatedDocument);
    return postValidated;
  };

  let completion;
  if (existing !== null && existing.trustedSignerHandoff !== null) {
    const recovered = await coordinator.recoverTrustedSigner({
      signingId,
      command: message,
      authenticatedDocument,
      validated,
      expiresAtMs,
      assertRecoveryContext: async (expectedDocument) => {
        await assertLivePrerequisites(expectedDocument);
        await assertReviewedPageBinding(message, expectedDocument);
      },
      assertPostPrompt,
    });
    if (recovered.status === 'cancelled') {
      throw new WalletBoundaryError(
        recovered.cancellation.reason === 'USER_REJECTED' ? 'USER_CANCELLED' : 'WALLET_ERROR',
        'The trusted wallet request ended without a signature. Start a fresh explicit review.',
      );
    }
    completion = recovered.completion;
  } else if (existing !== null && existing.completion !== null) {
    const recovered = await coordinator.recoverTrustedSigner({
      signingId,
      command: message,
      authenticatedDocument,
      validated,
      expiresAtMs,
      assertRecoveryContext: async (expectedDocument) => {
        await assertLivePrerequisites(expectedDocument);
        await assertReviewedPageBinding(message, expectedDocument);
      },
      assertPostPrompt,
    });
    if (recovered.status !== 'completed') {
      throw new WalletBoundaryError(
        'WALLET_ERROR',
        'The completed reviewed-message workflow changed during recovery.',
      );
    }
    completion = recovered.completion;
  } else {
    const { binding, state, walletSession } = await requireAuthenticatedReviewedPage(
      message,
      authenticatedDocument,
      sidePanelDocumentId,
    );
    if (!state.context?.economicActionsEnabled) {
      return commandError(
        'ECONOMIC_ACTIONS_DISABLED',
        `Signing is disabled for this asset: ${state.context?.disabledReason ?? 'UNKNOWN'}.`,
      );
    }
    if (!TRUSTED_WALLET_TRANSPORT_AVAILABLE || trustedSignerHandoffIntegration() === undefined) {
      return commandError(
        'TRUSTED_WALLET_TRANSPORT_REQUIRED',
        'Economic wallet prompts require an extension-controlled trusted signer origin.',
      );
    }
    await assertLivePrerequisites(authenticatedDocument);
    await assertActiveWalletBinding(binding, authenticatedDocument);
    await coordinator.launchTrustedSigner({
      signingId,
      command: message,
      authenticatedDocument,
      validated,
      expiresAtMs,
      walletSession,
      assertLaunchContext: async (expectedDocument) => {
        await assertLivePrerequisites(expectedDocument);
        await assertTrustedWalletTransportReviewedPage(message, expectedDocument);
      },
    });
    return commandError(
      'TRUSTED_SIGNER_RESULT_PENDING',
      'Signer review opened. Return to this exact page and click the action again to check its result.',
      true,
    );
  }
  const signatureBase58 = completion.signatureBase58;
  return message.type === 'SIGN_REVIEWED_OFFER'
    ? {
        ok: true,
        result: {
          address: validated.expectedAddress,
          offerHash: validated.offerHash,
          makerSignatureBase58: signatureBase58,
          authorization: 'reviewed-trusted-origin',
        },
      }
    : {
        ok: true,
        result: {
          address: validated.expectedAddress,
          intent: validated.intent,
          signatureBase58,
          authorization: 'reviewed-trusted-origin',
        },
      };
}

let reviewedMessageSigningCoordinator: ReviewedMessageSigningCoordinator | undefined;
const reviewedMessageWorkflowStore = new ReviewedMessageWorkflowStore();
let trustedSignerHandoffController: TrustedSignerHandoffController | null = null;
let trustedSignerOrigin: string | null = null;
let authenticatedWalletSessionCoordinator: AuthenticatedWalletSessionCoordinator | null = null;
let authenticatedWalletSessionReadiness: Promise<void> | null = null;
let authenticatedWalletSessionReadinessFailed = false;

function installAuthenticatedWalletSessionCoordinator(signerOrigin: string): void {
  const coordinator = new AuthenticatedWalletSessionCoordinator(
    new AuthenticatedWalletSessionStore(chrome.storage.session),
    {
      extensionId: chrome.runtime.id,
      signerOrigin,
    },
  );
  authenticatedWalletSessionCoordinator = coordinator;
  authenticatedWalletSessionReadinessFailed = false;
  authenticatedWalletSessionReadiness = restrictAuthenticatedWalletSessionStorage(
    chrome.storage.session,
  )
    .then(() => coordinator.purgeMalformedOrExpired(Date.now()))
    .then(() => undefined)
    .catch(() => {
      // Observe startup failure immediately. Every later session operation
      // sees the same fail-closed state without exposing persistence details.
      authenticatedWalletSessionReadinessFailed = true;
    });
}

async function requireAuthenticatedWalletSessionCoordinator(): Promise<AuthenticatedWalletSessionCoordinator> {
  const coordinator = authenticatedWalletSessionCoordinator;
  const readiness = authenticatedWalletSessionReadiness;
  if (coordinator === null || readiness === null) {
    throw new WalletBoundaryError(
      'AUTHENTICATED_WALLET_REQUIRED',
      'Authenticated wallet sessions require the configured trusted signer integration.',
    );
  }
  await readiness;
  if (authenticatedWalletSessionReadinessFailed) {
    throw new WalletBoundaryError(
      'AUTHENTICATED_WALLET_REQUIRED',
      'Authenticated wallet session persistence is unavailable.',
    );
  }
  return coordinator;
}

function trustedSignerHandoffIntegration():
  | Readonly<{
      controller: TrustedSignerHandoffController;
      signerOrigin: string;
      extensionId: string;
    }>
  | undefined {
  if (trustedSignerHandoffController === null || trustedSignerOrigin === null) return undefined;
  return {
    controller: trustedSignerHandoffController,
    signerOrigin: trustedSignerOrigin,
    extensionId: chrome.runtime.id,
  };
}

function getReviewedMessageSigningCoordinator(): ReviewedMessageSigningCoordinator {
  reviewedMessageSigningCoordinator ??= new ReviewedMessageSigningCoordinator(
    reviewedMessageWorkflowStore,
    Date.now,
    trustedSignerHandoffIntegration() ?? null,
  );
  return reviewedMessageSigningCoordinator;
}

async function acknowledgeInterruptedReviewedMessagePrompt(
  message: ReviewedOfferSigningCommand | ReviewedApiIntentSigningCommand,
): Promise<unknown> {
  // Recovery may intentionally cross a same-route reload. It only abandons an
  // ambiguous old-document claim and can never invoke the signer.
  await assertReviewedRouteBinding(message);
  const validated =
    message.type === 'SIGN_REVIEWED_OFFER'
      ? await validateReviewedOfferSigningCommand(message)
      : await validateReviewedApiIntentSigningCommand(message);
  const signingId = reviewedMessageSigningId(message, validated);
  const record = await reviewedMessageWorkflowStore.get(signingId);
  if (record !== null && record.trustedSignerHandoff !== null) {
    await getReviewedMessageSigningCoordinator().abandonTrustedSigner({
      signingId,
      command: message,
      authenticatedDocument: record.authenticatedDocument,
      validated,
      expiresAtMs: record.expiresAtMs,
      assertRecoveryContext: async () => {
        await assertReviewedRouteBinding(message);
      },
      assertPostPrompt: () =>
        message.type === 'SIGN_REVIEWED_OFFER'
          ? validateReviewedOfferSigningCommand(message)
          : validateReviewedApiIntentSigningCommand(message),
    });
    return { ok: true, result: { signingId, acknowledged: true } };
  }
  await getReviewedMessageSigningCoordinator().acknowledgeInterrupted({
    signingId,
    command: message,
    validated,
    expiresAtMs: reviewedMessageWorkflowExpiryMs(message, Date.now()),
  });
  return { ok: true, result: { signingId, acknowledged: true } };
}

let workflowExecutor: TransactionWorkflowExecutor | undefined;
const transactionWorkflowStore = new TransactionWorkflowStore();

function getWorkflowExecutor(): TransactionWorkflowExecutor {
  if (workflowExecutor) return workflowExecutor;
  const rpcUrl = import.meta.env.WXT_PUBLIC_SOLANA_RPC_HTTP;
  const configuredProgramId = import.meta.env.WXT_PUBLIC_PROGRAM_ID;
  if (!rpcUrl || !configuredProgramId) {
    throw new WalletBoundaryError(
      'PROGRAM_CONFIG_MISMATCH',
      'Transaction workflows require configured Solana RPC and settlement program values.',
    );
  }
  const trustedSignerHandoff = trustedSignerHandoffIntegration();
  workflowExecutor = new TransactionWorkflowExecutor({
    store: transactionWorkflowStore,
    rpcUrl,
    configuredProgramId,
    configuredChain: configuredWalletChain(),
    // Keep the execution substrate unreachable until all P0 gates are explicitly enabled.
    economicActionsEnabled: () => ECONOMIC_ACTIONS_ENABLED,
    assertExecutionContext: async (command, phase, authenticatedDocument) => {
      if (phase === 'send' && command.review.action === 'atomic_fill') {
        const ownership = await handleOwnershipCheck(command.address);
        if (!ownership.owned) {
          throw new WalletBoundaryError(
            'GET_ASSET_OWNER_MISMATCH',
            'Target ownership changed before the exact atomic-fill send.',
          );
        }
      }
      // Keep the exact page/document/session assertion last so the callback's
      // return is adjacent to the wallet or network side effect even when the
      // atomic-fill ownership check required an awaited RPC read.
      if (phase === 'recovery_observe') {
        await assertReviewedRouteBinding(command);
      } else if (
        phase === 'prepare' ||
        phase === 'simulation' ||
        phase === 'observe' ||
        phase === 'trusted_signer_recovery'
      ) {
        await assertReviewedPageBinding(command, authenticatedDocument);
      } else {
        await assertTrustedWalletTransportReviewedPage(command, authenticatedDocument);
      }
    },
    assertFinalizedActionState: async (command, _phase, minContextSlot) => {
      const config = await getProtocolConfig();
      const observation = await assertFinalizedReviewedActionState({
        command,
        config,
        rpcUrl,
        minContextSlot,
      });
      return { observedSlot: observation.observedSlot };
    },
    getApiProtocolDomain: async () => {
      const config = await getProtocolConfig();
      return {
        cluster: config.cluster,
        clusterGenesisHash: config.clusterGenesisHash,
        programId: config.programId,
        usdcMint: config.usdcMint,
        allowedTokenPrograms: config.allowedTokenPrograms,
        finality: config.finality,
        feeBps: config.feeBps,
        maxGiveNfts: config.maxGiveNfts,
      };
    },
    requestWalletSignature: async (
      command,
      authenticatedDocument,
      onWalletInvocationStarted,
      assertInvocationReady,
    ) => {
      const response = (await handleReviewedTransaction(
        command,
        authenticatedDocument,
        onWalletInvocationStarted,
        assertInvocationReady,
      )) as {
        ok?: unknown;
        result?: { signedTransactionBase64?: unknown };
        error?: { code?: unknown; message?: unknown };
      };
      if (response.ok !== true || typeof response.result?.signedTransactionBase64 !== 'string') {
        throw new WalletBoundaryError(
          typeof response.error?.code === 'string' ? response.error.code : 'WALLET_BOUNDARY_FAILED',
          typeof response.error?.message === 'string'
            ? response.error.message
            : 'Reviewed transaction signing failed closed.',
        );
      }
      return { signedTransactionBase64: response.result.signedTransactionBase64 };
    },
    ...(trustedSignerHandoff === undefined ? {} : { trustedSignerHandoff }),
  });
  return workflowExecutor;
}

function assertWorkflowPageAndDomain(
  record: NonNullable<Awaited<ReturnType<TransactionWorkflowExecutor['get']>>>,
  command: ReviewedPageCommand,
  authenticatedDocument: AuthenticatedDocumentBinding,
  options: Readonly<{ requireHistoricalDocument: boolean }> = {
    requireHistoricalDocument: true,
  },
): void {
  if (
    !matchesReviewedWorkflowRouteAndSigner(record, command) ||
    (options.requireHistoricalDocument &&
      !matchesReviewedWorkflowHistoricalDocument(record, command, authenticatedDocument))
  ) {
    throw new WalletBoundaryError(
      'ROUTE_CHANGED',
      'Persisted workflow differs from the reviewed wallet/page binding.',
    );
  }
}

async function assertFinalizedWorkflowSignature(
  record: NonNullable<Awaited<ReturnType<TransactionWorkflowExecutor['get']>>>,
): Promise<number> {
  const rpcUrl = import.meta.env.WXT_PUBLIC_SOLANA_RPC_HTTP;
  const signature = record.orchestration.signature;
  if (!rpcUrl || record.orchestration.phase !== 'finalized' || signature === null) {
    throw new WalletBoundaryError(
      'WORKFLOW_NOT_FINALIZED',
      'The required reviewed transaction is not finalized.',
    );
  }
  await authenticatePersistedReviewedTransaction(record, { semanticRpcUrl: rpcUrl });
  const observation = await getFinalizedSignatureObservation({
    rpcUrl,
    signature,
    recentBlockhash: record.orchestration.recentBlockhash,
    lastValidBlockHeight: record.orchestration.lastValidBlockHeight,
  });
  if (observation.status !== 'finalized') {
    throw new WalletBoundaryError(
      'WORKFLOW_NOT_FINALIZED',
      'The required transaction is no longer observed finalized.',
    );
  }
  return observation.observedSlot;
}

async function assertOfferSigningWorkflows(
  command: ReviewedOfferSigningCommand,
  authenticatedDocument: AuthenticatedDocumentBinding,
  minContextSlot = 0,
): Promise<void> {
  const [createRecord, altRecord] = await Promise.all([
    getWorkflowExecutor().get(command.createPrepWorkflowId),
    getWorkflowExecutor().get(command.altWorkflowId),
  ]);
  if (createRecord === null || altRecord === null) {
    throw new WalletBoundaryError(
      'WORKFLOW_NOT_FINALIZED',
      'Offer signing requires its exact ALT and create-preparation workflows.',
    );
  }
  assertWorkflowPageAndDomain(createRecord, command, authenticatedDocument);
  assertWorkflowPageAndDomain(altRecord, command, authenticatedDocument);
  if (
    createRecord.reviewedTransaction.review.action !== 'create_prep' ||
    altRecord.reviewedTransaction.review.action !== 'alt_lifecycle' ||
    createRecord.reviewedTransaction.review.canonicalOfferBase64 !== command.canonicalOfferBase64 ||
    altRecord.reviewedTransaction.review.canonicalOfferBase64 !== command.canonicalOfferBase64 ||
    createRecord.reviewedTransaction.review.programId !== command.programId ||
    altRecord.reviewedTransaction.review.programId !== command.programId ||
    createRecord.reviewedTransaction.review.expectedClusterGenesisHash !==
      command.expectedClusterGenesisHash ||
    altRecord.reviewedTransaction.review.expectedClusterGenesisHash !==
      command.expectedClusterGenesisHash ||
    altRecord.altLifecycleState === null ||
    altRecord.altLifecycleState.status !== 'ready' ||
    altRecord.altLifecycleState.inFlight !== null
  ) {
    throw new WalletBoundaryError(
      'WORKFLOW_INTENT_MISMATCH',
      'Offer signing prerequisites differ from the reviewed canonical offer.',
    );
  }
  const createReview = createRecord.reviewedTransaction.review;
  const altReview = altRecord.reviewedTransaction.review;
  if (createReview.action !== 'create_prep' || altReview.action !== 'alt_lifecycle') {
    throw new WalletBoundaryError(
      'WORKFLOW_INTENT_MISMATCH',
      'Offer signing requires exact maker preparation workflow kinds.',
    );
  }
  const createSources = createRecord.reviewedTransaction.review.giveNfts.map(
    ({ source, mint }) => ({
      source,
      mint,
    }),
  );
  const altSources = altRecord.reviewedTransaction.review.giveNfts.map(({ source, mint }) => ({
    source,
    mint,
  }));
  const createUsdc = createRecord.reviewedTransaction.review.usdc;
  const altUsdc = altRecord.reviewedTransaction.review.usdc;
  if (
    JSON.stringify(createSources) !== JSON.stringify(altSources) ||
    createUsdc?.source !== altUsdc?.source ||
    createUsdc?.mint !== altUsdc?.mint ||
    command.lookupTable.address !== altRecord.altLifecycleState.plan.tableAddress ||
    JSON.stringify(command.lookupTable.addresses) !==
      JSON.stringify(altRecord.altLifecycleState.plan.addresses)
  ) {
    throw new WalletBoundaryError(
      'WORKFLOW_INTENT_MISMATCH',
      'Offer sources or frozen lookup snapshot differ from its reviewed workflows.',
    );
  }
  const finalizedWorkflowSlots = await Promise.all([
    assertFinalizedWorkflowSignature(createRecord),
    assertFinalizedWorkflowSignature(altRecord),
  ]);
  const rpcUrl = import.meta.env.WXT_PUBLIC_SOLANA_RPC_HTTP;
  if (!rpcUrl) {
    throw new WalletBoundaryError('RPC_NOT_CONFIGURED', 'Solana RPC is not configured.');
  }
  const altObservation = await getFinalizedAddressLookupTableObservation({
    rpcUrl,
    tableAddress: command.lookupTable.address,
  });
  const reconciliation = reconcileAddressLookupTableLifecycle(
    altRecord.altLifecycleState,
    altObservation,
  );
  if (
    reconciliation.action.kind !== 'ready' ||
    toPublicKey(reconciliation.action.snapshot.address).toBase58() !==
      command.lookupTable.address ||
    JSON.stringify(
      reconciliation.action.snapshot.addresses.map((address) => toPublicKey(address).toBase58()),
    ) !== JSON.stringify(command.lookupTable.addresses)
  ) {
    throw new WalletBoundaryError(
      'WORKFLOW_NOT_FINALIZED',
      'The offer lookup table is not currently frozen, active, and exact.',
    );
  }

  // Approval finality is not sufficient: the maker can revoke delegation,
  // transfer a source, spend token balance, invalidate nonce, or reach expiry
  // before the offer-signature prompt. Re-read exact post-approval readiness
  // without depending on a future taker's target-NFT ownership.
  const readiness = await loadFinalizedMakerOfferReadiness({
    rpcUrl,
    config: await getProtocolConfig(),
    offer: decodeCanonicalOffer(base64ToBytes(command.canonicalOfferBase64)),
    makerSources: {
      giveNfts: createSources.map(({ mint, source }) => ({ mint, tokenAccount: source })),
      ...(createUsdc === undefined ? {} : { usdcTokenAccount: createUsdc.source }),
    },
    minContextSlot: Math.max(
      minContextSlot,
      altObservation.observedSlot,
      ...finalizedWorkflowSlots,
    ),
  });
  const normalizedAllowlist = (selection: { kind: number; key: unknown }) => ({
    kind: selection.kind,
    key: toPublicKey(selection.key as Parameters<typeof toPublicKey>[0]).toBase58(),
  });
  if (
    JSON.stringify(normalizedAllowlist(readiness.targetAllowlist)) !==
      JSON.stringify(normalizedAllowlist(altReview.targetNftAllowlist)) ||
    readiness.giveNfts.length !== altReview.giveNfts.length ||
    readiness.giveNfts.some(
      (observed, index) =>
        observed.mint !== altReview.giveNfts[index]?.mint ||
        observed.source !== altReview.giveNfts[index]?.source ||
        JSON.stringify(normalizedAllowlist(observed.allowlist)) !==
          JSON.stringify(normalizedAllowlist(altReview.giveNfts[index]!.allowlist)),
    ) ||
    (createUsdc === undefined) !== (readiness.usdc === undefined) ||
    (createUsdc !== undefined &&
      readiness.usdc !== undefined &&
      (createUsdc.mint !== readiness.usdc.mint ||
        createUsdc.source !== readiness.usdc.source ||
        createUsdc.amountBaseUnits !== readiness.usdc.amountBaseUnits ||
        createUsdc.decimals !== readiness.usdc.decimals))
  ) {
    throw new WalletBoundaryError(
      'WORKFLOW_INTENT_MISMATCH',
      'Finalized maker approvals or allowlists differ from the reviewed offer.',
    );
  }
}

async function assertApiIntentWorkflow(
  command: ReviewedApiIntentSigningCommand,
  authenticatedDocument: AuthenticatedDocumentBinding,
): Promise<void> {
  if (command.intent.action === 'asset_preference') {
    const ownership = await handleOwnershipCheckForMint(command.address, command.targetMint);
    if (!ownership.owned) {
      throw new WalletBoundaryError(
        'TARGET_OWNER_MISMATCH',
        'Asset preference signing requires fresh finalized ownership of the reviewed asset.',
      );
    }
    return;
  }
  const record = await getWorkflowExecutor().get(command.workflowId!);
  if (record === null) {
    throw new WalletBoundaryError(
      'WORKFLOW_NOT_FINALIZED',
      'Signed lifecycle intent requires its exact transaction workflow.',
    );
  }
  // The new lifecycle-message prompt is strictly bound to its current
  // document/session. Its finalized or already-attempted transaction proof is
  // historical evidence and may have been recovered after a reload/browser
  // restore, so do not require the prerequisite's old tab/document identity.
  // Route, mint, chain, signer, canonical bytes, signature, and state remain
  // exact below.
  assertWorkflowPageAndDomain(record, command, authenticatedDocument, {
    requireHistoricalDocument: false,
  });
  const rpcUrl = import.meta.env.WXT_PUBLIC_SOLANA_RPC_HTTP;
  if (!rpcUrl) {
    throw new WalletBoundaryError('RPC_NOT_CONFIGURED', 'Solana RPC is not configured.');
  }
  await authenticatePersistedReviewedTransaction(record, { semanticRpcUrl: rpcUrl });
  const review = record.reviewedTransaction.review;
  if (
    review.canonicalOfferBase64 !== command.intent.canonicalOfferBase64 ||
    review.programId !== command.intent.programId ||
    review.expectedClusterGenesisHash !== command.intent.clusterGenesisHash ||
    record.orchestration.signature !== command.intent.txSignature
  ) {
    throw new WalletBoundaryError(
      'WORKFLOW_INTENT_MISMATCH',
      'Signed lifecycle intent differs from its authenticated workflow.',
    );
  }
  if (command.intent.action === 'cancel_observation') {
    if (review.action !== 'cancel') {
      throw new WalletBoundaryError(
        'WORKFLOW_INTENT_MISMATCH',
        'Cancel observation requires a reviewed cancel workflow.',
      );
    }
    await assertFinalizedWorkflowSignature(record);
    return;
  }
  if (review.action !== 'atomic_fill' || record.orchestration.sendAttempts < 1) {
    throw new WalletBoundaryError(
      'WORKFLOW_INTENT_MISMATCH',
      'Offer attempt requires a sent reviewed atomic-fill workflow.',
    );
  }
  if (command.intent.outcome === 'submitted') {
    if (
      !['confirming', 'finalized', 'failed', 'needs_rebuild'].includes(record.orchestration.phase)
    ) {
      throw new WalletBoundaryError(
        'WORKFLOW_INTENT_MISMATCH',
        'Submitted attempt is not backed by an observed send transition.',
      );
    }
    return;
  }
  if (
    (record.orchestration.phase !== 'failed' && record.orchestration.phase !== 'needs_rebuild') ||
    record.orchestration.failure === null ||
    command.intent.errorCode !== record.orchestration.failure.code
  ) {
    throw new WalletBoundaryError(
      'WORKFLOW_INTENT_MISMATCH',
      'Failed attempt error does not match the terminal workflow state.',
    );
  }
}

async function assertReviewedMessageProviderPrerequisites(
  message: ReviewedOfferSigningCommand | ReviewedApiIntentSigningCommand,
  validated: ValidatedReviewedMessage,
  authenticatedDocument: AuthenticatedDocumentBinding,
): Promise<void> {
  const observedSlot = await assertReviewedDomainLive({
    programId: validated.programId,
    expectedClusterGenesisHash: validated.expectedClusterGenesisHash,
    allowPaused: reviewedMessageAllowsPausedProtocol(message),
    ...(message.type === 'SIGN_REVIEWED_OFFER'
      ? { canonicalOfferBase64: message.canonicalOfferBase64 }
      : message.intent.action === 'asset_preference'
        ? {}
        : { canonicalOfferBase64: message.intent.canonicalOfferBase64 }),
  });
  if (message.type === 'SIGN_REVIEWED_OFFER') {
    await assertOfferSigningWorkflows(message, authenticatedDocument, observedSlot);
  } else {
    await assertApiIntentWorkflow(message, authenticatedDocument);
  }
}

function assertProviderTimeMarketplaceState(
  command: ReviewedPageCommand,
  authenticatedDocument: AuthenticatedDocumentBinding,
): void {
  const state = tabStates.get(command.tabId);
  if (
    state?.context === null ||
    state === undefined ||
    state.documentId !== authenticatedDocument.documentId ||
    state.documentId !== authenticatedDocument.documentEpoch ||
    state.expectedOrigin !== command.origin ||
    state.routeKey !== command.routeKey ||
    state.context.routeKey !== command.routeKey ||
    state.context.mint !== command.targetMint ||
    command.chain !== configuredWalletChain() ||
    !state.context.economicActionsEnabled ||
    !ECONOMIC_ACTIONS_ENABLED ||
    !TRUSTED_WALLET_TRANSPORT_AVAILABLE
  ) {
    throw new WalletBoundaryError(
      'DOCUMENT_CHANGED',
      'The reviewed marketplace document or activation state changed before the wallet prompt.',
    );
  }
}

const authorizeTrustedSignerPromptStarted: TrustedSignerPromptStartedAuthorizer = async (input) => {
  if (input.request.body.operation === 'connect') {
    throw new WalletBoundaryError(
      'AUTHENTICATED_WALLET_REQUIRED',
      'Wallet discovery has no reviewed provider-time workflow authorization.',
    );
  }
  if (!ECONOMIC_ACTIONS_ENABLED || !TRUSTED_WALLET_TRANSPORT_AVAILABLE) {
    throw new WalletBoundaryError(
      'TRUSTED_WALLET_TRANSPORT_REQUIRED',
      'Provider-time wallet authorization remains disabled for this build.',
    );
  }

  let walletSessionClaimedAtMs: number | null = null;
  let walletSessionPersistedAtMs: number | null = null;
  let claimedSessionExpiresAtMs: number | null = null;
  let finalBrowserAuthorizedAtMs: number | null = null;
  let capabilityPromptStartedAtMs: number | null = null;
  let capabilityPromptStartedCommitted = false;
  let browserAuthorizationChecks = 0;

  const assertFinalBrowserContext = async (
    command: ReviewedPageCommand,
    authenticatedDocument: AuthenticatedDocumentBinding,
    expectedSignerTabId: number,
    sessionExpiresAtMs: number,
  ): Promise<void> => {
    if (
      walletSessionClaimedAtMs === null ||
      walletSessionPersistedAtMs === null ||
      claimedSessionExpiresAtMs === null ||
      claimedSessionExpiresAtMs !== sessionExpiresAtMs ||
      browserAuthorizationChecks > 1 ||
      (browserAuthorizationChecks === 0 && capabilityPromptStartedAtMs !== null) ||
      (browserAuthorizationChecks === 1 && capabilityPromptStartedAtMs === null)
    ) {
      throw new WalletBoundaryError(
        'AUTHENTICATED_WALLET_REQUIRED',
        'Authenticated wallet prompt correlation is invalid.',
      );
    }
    assertProviderTimeMarketplaceState(command, authenticatedDocument);
    await assertTrustedSignerPromptBrowserAuthorization({
      browser: {
        getFrame: (details) => chrome.webNavigation.getFrame(details),
        getTab: (tabId) => chrome.tabs.get(tabId),
        getLastFocusedWindow: (details) => chrome.windows.getLastFocused(details),
      },
      marketplace: {
        tabId: command.tabId,
        origin: command.origin,
        routeKey: command.routeKey,
        documentId: authenticatedDocument.documentId,
      },
      signerDocument: input.signerDocument,
      expectedSignerTabId,
    });
    // The first proof establishes the commit bounds. The second proof runs
    // after the irreversible capability write and is the final browser await
    // before the configured authorizer returns to the coordinator.
    assertProviderTimeMarketplaceState(command, authenticatedDocument);
    const finalNowMs = Date.now();
    if (
      !Number.isSafeInteger(finalNowMs) ||
      finalNowMs < input.nowMs ||
      finalNowMs < walletSessionClaimedAtMs ||
      finalNowMs < walletSessionPersistedAtMs ||
      (capabilityPromptStartedAtMs !== null && finalNowMs < capabilityPromptStartedAtMs) ||
      finalNowMs >= input.request.body.expiresAtMs ||
      finalNowMs >= sessionExpiresAtMs
    ) {
      throw new WalletBoundaryError(
        'WALLET_PROMPT_EXPIRED',
        'The reviewed request or authenticated wallet session expired before authorization.',
      );
    }
    finalBrowserAuthorizedAtMs = finalNowMs;
    browserAuthorizationChecks += 1;
  };

  const claimWalletSessionUse = async (context: {
    walletSession: AuthenticatedWalletSessionPrelaunchSnapshot;
    expectedSignerTabId: number;
  }): Promise<void> => {
    if (
      input.expectedSignerTabId !== context.expectedSignerTabId ||
      walletSessionClaimedAtMs !== null ||
      walletSessionPersistedAtMs !== null ||
      claimedSessionExpiresAtMs !== null
    ) {
      throw new WalletBoundaryError(
        'AUTHENTICATED_WALLET_REQUIRED',
        'Authenticated wallet prompt correlation is invalid.',
      );
    }
    const sessions = await requireAuthenticatedWalletSessionCoordinator();
    try {
      const authorization = await claimAuthenticatedWalletPromptUse(sessions, {
        session: context.walletSession,
        request: input.request,
        claimId: input.claimId,
        signerDocument: input.signerDocument,
        expectedSignerTabId: context.expectedSignerTabId,
        nowMs: input.nowMs,
      });
      walletSessionClaimedAtMs = authorization.record.useClaim.claimedAtMs;
      walletSessionPersistedAtMs = authorization.persistedAtMs;
      claimedSessionExpiresAtMs = authorization.record.transcript.sessionExpiresAtMs;
    } catch {
      throw new WalletBoundaryError(
        'AUTHENTICATED_WALLET_REQUIRED',
        'Authenticated wallet prompt correlation is invalid.',
      );
    }
  };

  const commitCapabilityPromptStarted = async (): Promise<void> => {
    const notBeforeMs = finalBrowserAuthorizedAtMs;
    const sessionExpiresAtMs = claimedSessionExpiresAtMs;
    if (
      capabilityPromptStartedCommitted ||
      capabilityPromptStartedAtMs !== null ||
      browserAuthorizationChecks !== 1 ||
      notBeforeMs === null ||
      walletSessionClaimedAtMs === null ||
      walletSessionPersistedAtMs === null ||
      sessionExpiresAtMs === null ||
      notBeforeMs < walletSessionClaimedAtMs ||
      notBeforeMs < walletSessionPersistedAtMs
    ) {
      throw new WalletBoundaryError(
        'AUTHENTICATED_WALLET_REQUIRED',
        'Authenticated wallet prompt correlation is invalid.',
      );
    }
    const committed = await input.commitPromptStarted({
      notBeforeMs,
      expiresAtMs: Math.min(input.request.body.expiresAtMs, sessionExpiresAtMs),
    });
    if (
      committed.phase !== 'prompt_started' ||
      committed.claimId !== input.claimId ||
      committed.expectedSignerTabId !== input.expectedSignerTabId ||
      committed.request.requestDigestHex !== input.request.requestDigestHex ||
      committed.signerDocument.origin !== input.signerDocument.origin ||
      committed.signerDocument.tabId !== input.signerDocument.tabId ||
      committed.signerDocument.documentId !== input.signerDocument.documentId ||
      committed.signerDocument.frameId !== input.signerDocument.frameId ||
      committed.signerDocument.documentLifecycle !== input.signerDocument.documentLifecycle ||
      committed.signerDocument.pathname !== input.signerDocument.pathname
    ) {
      throw new WalletBoundaryError(
        'AUTHENTICATED_WALLET_REQUIRED',
        'Authenticated wallet prompt correlation is invalid.',
      );
    }
    capabilityPromptStartedAtMs = committed.promptStartedAtMs;
    capabilityPromptStartedCommitted = true;
  };

  if (input.request.body.operation === 'signTransaction') {
    await getWorkflowExecutor().authorizeTrustedSignerPromptStart({
      requestId: input.request.body.requestId,
      requestDigestHex: input.request.requestDigestHex,
      request: input.request,
      providerTimeMs: input.nowMs,
      claimWalletSessionUse,
      commitPromptStarted: commitCapabilityPromptStarted,
      assertFinalBrowserContext: (context) =>
        assertFinalBrowserContext(
          context.reviewedTransaction,
          context.authenticatedDocument,
          context.expectedSignerTabId,
          context.walletSession.sessionExpiresAtMs,
        ),
    });
  } else {
    await getReviewedMessageSigningCoordinator().authorizeTrustedSignerPromptStart({
      requestId: input.request.body.requestId,
      requestDigestHex: input.request.requestDigestHex,
      request: input.request,
      providerTimeMs: input.nowMs,
      claimWalletSessionUse,
      commitPromptStarted: commitCapabilityPromptStarted,
      assertCurrentWorkflowContext: (context) =>
        assertReviewedMessageProviderPrerequisites(
          context.command,
          context.validated,
          context.authenticatedDocument,
        ),
      assertFinalBrowserContext: (context) =>
        assertFinalBrowserContext(
          context.command,
          context.authenticatedDocument,
          context.expectedSignerTabId,
          context.walletSession.sessionExpiresAtMs,
        ),
    });
  }
  if (
    !capabilityPromptStartedCommitted ||
    capabilityPromptStartedAtMs === null ||
    finalBrowserAuthorizedAtMs === null ||
    browserAuthorizationChecks !== 2
  ) {
    throw new WalletBoundaryError(
      'AUTHENTICATED_WALLET_REQUIRED',
      'Authenticated wallet prompt correlation is invalid.',
    );
  }
  return {
    // Carry the second, post-commit browser/session proof into the
    // coordinator's final ACK clock gate so rollback cannot hide elapsed time.
    acknowledgementNotBeforeMs: finalBrowserAuthorizedAtMs,
  };
};

async function publicWorkflowRecord(
  record: NonNullable<Awaited<ReturnType<TransactionWorkflowExecutor['get']>>>,
): Promise<unknown> {
  let documentMatches = false;
  try {
    await assertReviewedPageBinding(record.reviewedTransaction, record.authenticatedDocument);
    documentMatches = true;
  } catch {
    // Route-bound recovery may intentionally inspect an old-document record.
  }
  return projectPublicTransactionWorkflow(record, { documentMatches });
}

async function workflowResult(
  record: Awaited<ReturnType<TransactionWorkflowExecutor['get']>>,
): Promise<unknown> {
  if (record === null) return { ok: true, result: { workflow: null, action: null } };
  return {
    ok: true,
    result: {
      workflow: await publicWorkflowRecord(record),
      action: getTransactionOrchestrationAction(record.orchestration),
    },
  };
}

export default defineBackground({
  type: 'module',
  main() {
    const configuredSignerOrigin = import.meta.env.WXT_PUBLIC_TRUSTED_SIGNER_ORIGIN;
    const trustedSignerRuntime = installTrustedSignerRuntime({
      configuredSignerOrigin,
      extensionId: chrome.runtime.id,
      storageSession: chrome.storage.session,
      onMessageExternal: chrome.runtime.onMessageExternal,
      authorizePromptStarted: authorizeTrustedSignerPromptStarted,
    });
    if (trustedSignerRuntime !== null) {
      if (typeof configuredSignerOrigin !== 'string' || configuredSignerOrigin.length === 0) {
        throw new Error('Configured trusted signer runtime is missing its exact origin.');
      }
      trustedSignerOrigin = configuredSignerOrigin;
      installAuthenticatedWalletSessionCoordinator(configuredSignerOrigin);
      trustedSignerHandoffController = new TrustedSignerHandoffController({
        runtime: trustedSignerRuntime,
        signerOrigin: configuredSignerOrigin,
        extensionId: chrome.runtime.id,
        tabs: {
          create: async (properties) => {
            const tab = await chrome.tabs.create(properties);
            return tab.id === undefined ? {} : { id: tab.id };
          },
          update: (tabId, properties) => chrome.tabs.update(tabId, properties),
          remove: async (tabId) => {
            await chrome.tabs.remove(tabId);
          },
        },
      });
    }
    void trustedSignerRuntime?.ready().catch(() => {
      // The listener remains installed so configured senders receive a generic
      // fail-closed persistence error. No capability bytes are released until
      // trusted-context storage restriction and startup cleanup both succeed.
    });
    void Promise.all([
      transactionWorkflowStore.purgeInvalidExpiredOrRetainedTerminal(),
      reviewedMessageWorkflowStore.purgeInvalidOrExpired(),
    ]).catch(() => {
      // Purge is privacy/storage hygiene only; a storage failure must not make
      // background startup less fail-closed for reviewed commands.
    });
    chrome.runtime.onMessage.addListener((raw, sender, sendResponse) => {
      const parsed = RuntimeMessageSchema.safeParse(raw);
      if (!parsed.success) return undefined;
      const message = parsed.data;
      const isWalletControlMessage = [
        'SIGN_REVIEWED_OFFER',
        'SIGN_REVIEWED_API_INTENT',
        'ACKNOWLEDGE_INTERRUPTED_REVIEWED_MESSAGE_PROMPT',
        'LIST_INTERRUPTED_REVIEWED_MESSAGE_PROMPTS',
        'PREPARE_REVIEWED_TRANSACTION_WORKFLOW',
        'SIMULATE_REVIEWED_TRANSACTION_WORKFLOW',
        'SIGN_REVIEWED_TRANSACTION_WORKFLOW',
        'SEND_REVIEWED_TRANSACTION_WORKFLOW',
        'OBSERVE_REVIEWED_TRANSACTION_WORKFLOW',
        'GET_REVIEWED_TRANSACTION_WORKFLOW',
        'ACKNOWLEDGE_INTERRUPTED_WALLET_PROMPT',
        'ABANDON_REVIEWED_TRANSACTION_WORKFLOW',
        'LIST_RECOVERABLE_REVIEWED_TRANSACTION_WORKFLOWS',
      ].includes(message.type);
      const trustedSidePanel = isTrustedSidePanelSender(sender, chrome.runtime.id);
      const uiInstanceKey = sidePanelInstanceKey(sender, chrome.runtime.id);

      const work = async (): Promise<unknown> => {
        if (isWalletControlMessage && (!trustedSidePanel || uiInstanceKey === null)) {
          return commandError(
            'UNTRUSTED_COMMAND_SOURCE',
            'Wallet commands are accepted only from the Desk Swap side panel.',
          );
        }
        if (message.type === 'CONTENT_INIT') {
          if (typeof sender.tab?.id !== 'number') throw new Error('Missing sender tab');
          return initializeTab(
            sender.tab.id,
            sender.documentId ?? null,
            message.origin,
            message.href,
          );
        }
        if (message.type === 'PAGE_ASSET_CANDIDATE') {
          if (typeof sender.tab?.id !== 'number') throw new Error('Missing sender tab');
          return acceptCandidate(sender.tab.id, message);
        }
        if (message.type === 'PAGE_ASSET_UNRESOLVED') {
          if (typeof sender.tab?.id === 'number') {
            const state = tabStates.get(sender.tab.id);
            if (state?.channelId === message.channelId) {
              state.context = null;
            }
          }
          return { ok: true };
        }
        if (message.type === 'GET_ACTIVE_TAB_CONTEXT') {
          const tabId = await activeTabId();
          if (tabId !== null && !tabStates.has(tabId)) {
            void chrome.tabs.sendMessage(tabId, { type: 'DESK_REINITIALIZE_CONTENT' }).catch(() => {
              // Unsupported tabs have no content script; the safe result remains null.
            });
          }
          return { context: tabId === null ? null : (tabStates.get(tabId)?.context ?? null) };
        }
        if (message.type === 'CHECK_ACTIVE_WALLET_OWNERSHIP') {
          return handleOwnershipCheck(message.address);
        }
        if (message.type === 'LIST_INTERRUPTED_REVIEWED_MESSAGE_PROMPTS') {
          const prompts = await reviewedMessageWorkflowStore.listInterrupted();
          const activePrompts: Array<{
            signingId: string;
            reviewedMessage: ReviewedOfferSigningCommand | ReviewedApiIntentSigningCommand;
            requestedAtMs: number;
            trustedSignerHandoffPhase:
              | 'issued'
              | 'launch_attempted'
              | 'consumed_pending_ack'
              | 'cancelled_pending_ack'
              | null;
          }> = [];
          for (const prompt of prompts) {
            try {
              await assertReviewedRouteBinding(prompt.reviewedMessage);
              activePrompts.push({
                signingId: prompt.signingId,
                reviewedMessage: prompt.reviewedMessage,
                requestedAtMs: prompt.requestedAtMs,
                trustedSignerHandoffPhase: prompt.trustedSignerHandoffPhase,
              });
            } catch {
              // Recovery is shown only on the exact currently active
              // tab/origin/route/mint/cluster binding that created the claim.
            }
          }
          return { ok: true, result: { prompts: activePrompts } };
        }
        if (message.type === 'LIST_RECOVERABLE_REVIEWED_TRANSACTION_WORKFLOWS') {
          const records = await transactionWorkflowStore.list();
          const workflows: unknown[] = [];
          for (const record of records) {
            try {
              await assertReviewedRouteBinding(record.reviewedTransaction);
              workflows.push(await publicWorkflowRecord(record));
            } catch {
              // Expose recovery only on the exact current public route/domain.
            }
          }
          return { ok: true, result: { workflows } };
        }
        if (message.type === 'SIGN_REVIEWED_OFFER' || message.type === 'SIGN_REVIEWED_API_INTENT') {
          return handleReviewedMessageSigning(message, requireSidePanelDocumentId(uiInstanceKey));
        }
        if (message.type === 'ACKNOWLEDGE_INTERRUPTED_REVIEWED_MESSAGE_PROMPT') {
          return acknowledgeInterruptedReviewedMessagePrompt(message.reviewedMessage);
        }
        if (message.type === 'PREPARE_REVIEWED_TRANSACTION_WORKFLOW') {
          const { authenticatedDocument } = await assertReviewedPageBinding(
            message.reviewedTransaction,
          );
          const record = await getWorkflowExecutor().prepare({
            workflowId: message.workflowId,
            reviewedTransaction: message.reviewedTransaction,
            authenticatedDocument,
            lastValidBlockHeight: message.lastValidBlockHeight,
            expiresAtMs: message.expiresAtMs,
            ...(message.altLifecycleState === undefined
              ? {}
              : {
                  altLifecycleState: parseAddressLookupTableLifecycleState(
                    message.altLifecycleState,
                  ),
                }),
          });
          return workflowResult(record);
        }
        if (message.type === 'GET_REVIEWED_TRANSACTION_WORKFLOW') {
          const record = await getWorkflowExecutor().get(message.workflowId);
          if (record !== null) await assertReviewedRouteBinding(record.reviewedTransaction);
          return workflowResult(record);
        }
        if (message.type === 'ACKNOWLEDGE_INTERRUPTED_WALLET_PROMPT') {
          const current = await getWorkflowExecutor().get(message.workflowId);
          if (current !== null) await assertReviewedRouteBinding(current.reviewedTransaction);
          return workflowResult(
            await getWorkflowExecutor().acknowledgeInterruptedWalletPrompt(message.workflowId),
          );
        }
        if (message.type === 'ABANDON_REVIEWED_TRANSACTION_WORKFLOW') {
          const current = await getWorkflowExecutor().get(message.workflowId);
          if (current !== null) await assertReviewedRouteBinding(current.reviewedTransaction);
          return workflowResult(
            await getWorkflowExecutor().abandonUnattemptedWorkflow(message.workflowId),
          );
        }
        if (message.type === 'SIMULATE_REVIEWED_TRANSACTION_WORKFLOW') {
          const current = await getWorkflowExecutor().get(message.workflowId);
          if (current !== null) {
            await assertReviewedPageBinding(
              current.reviewedTransaction,
              current.authenticatedDocument,
            );
          }
          return workflowResult(await getWorkflowExecutor().simulate(message.workflowId));
        }
        if (message.type === 'SIGN_REVIEWED_TRANSACTION_WORKFLOW') {
          const current = await getWorkflowExecutor().get(message.workflowId);
          let walletSession: AuthenticatedWalletSessionPrelaunchSnapshot | undefined;
          if (current !== null) {
            if (current.trustedSignerHandoff === null) {
              const authenticated = await requireAuthenticatedReviewedPage(
                current.reviewedTransaction,
                current.authenticatedDocument,
                requireSidePanelDocumentId(uiInstanceKey),
              );
              walletSession = authenticated.walletSession;
            } else {
              // Pulling or cleaning up an already-launched signer outcome can
              // never open a prompt. Require the exact reviewed document, but
              // do not require a still-live wallet session for this recovery.
              await assertReviewedPageBinding(
                current.reviewedTransaction,
                current.authenticatedDocument,
              );
            }
          }
          return workflowResult(
            await getWorkflowExecutor().sign(message.workflowId, walletSession),
          );
        }
        if (message.type === 'SEND_REVIEWED_TRANSACTION_WORKFLOW') {
          const current = await getWorkflowExecutor().get(message.workflowId);
          if (current !== null) {
            await assertReviewedRouteBinding(current.reviewedTransaction);
          }
          return workflowResult(await getWorkflowExecutor().send(message.workflowId));
        }
        if (message.type === 'OBSERVE_REVIEWED_TRANSACTION_WORKFLOW') {
          const current = await getWorkflowExecutor().get(message.workflowId);
          if (current !== null) {
            await assertReviewedRouteBinding(current.reviewedTransaction);
          }
          return workflowResult(await getWorkflowExecutor().observe(message.workflowId));
        }
        return { ok: false };
      };

      void work().then(sendResponse, (error: unknown) => {
        if (isWalletControlMessage) {
          sendResponse(walletBoundaryFailure(error));
          return;
        }
        sendResponse({
          error: {
            code: 'BACKGROUND_REQUEST_FAILED',
            message: error instanceof Error ? error.message : 'Background request failed',
            retryable: false,
          },
        });
      });
      return true;
    });

    chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
      if (changeInfo.url || changeInfo.status === 'loading') {
        const state = tabStates.get(tabId);
        if (state) state.context = null;
      }
    });
    chrome.tabs.onRemoved.addListener((tabId) => {
      tabStates.delete(tabId);
      mainWorldInstallations.delete(tabId);
    });
    chrome.action.onClicked.addListener((tab) => {
      if (typeof tab.id === 'number') void chrome.sidePanel.open({ tabId: tab.id });
    });
  },
});
