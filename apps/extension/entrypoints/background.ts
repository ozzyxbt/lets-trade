import { base64ToBytes } from '@desk/domain';
import { z } from 'zod';

import { isSolanaPublicKey, settlementCapability } from '../src/adapters';
import type { PageAssetContext } from '../src/adapters/types';
import {
  BridgeResponseSchema,
  SignTransactionResultSchema,
  type BridgeRequest,
} from '../src/bridge/messages';
import {
  validateReviewedTransactionCommand,
  type ReviewedTransactionCommand,
} from '../src/bridge/reviewed-signing';
import {
  assertWalletPreservedTransaction,
  assertWalletSignatureAuthentic,
} from '../src/bridge/transaction-integrity';
import { checkClassicNftOwnership } from '../src/lib/solana-rpc';
import {
  RuntimeMessageSchema,
  WalletForwardResponseSchema,
  type PageAssetCandidateMessage,
} from '../src/messaging/runtime';

const ALLOWED_ORIGINS = new Set([
  'https://collectorcrypt.com',
  'https://www.collectorcrypt.com',
  'https://phygitals.com',
  'https://www.phygitals.com',
]);
const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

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

function activateWalletBridge(channelId: string, expectedOrigin: string): void {
  const page = window as Window & {
    __deskInstallWalletBridgeV1?: (channel: string, origin: string) => void;
  };
  const install = page.__deskInstallWalletBridgeV1;
  if (typeof install !== 'function') throw new Error('Wallet bridge installer unavailable');
  install(channelId, expectedOrigin);
  delete page.__deskInstallWalletBridgeV1;
}

async function installMainWorld(tabId: number, channelId: string, origin: string): Promise<void> {
  const target = { tabId, allFrames: false };
  await chrome.scripting.executeScript({
    target,
    world: 'MAIN',
    files: ['wallet-bridge.js'],
  });
  await chrome.scripting.executeScript({
    target,
    world: 'MAIN',
    func: activateWalletBridge,
    args: [channelId, origin],
  });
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
  origin: string,
  href: string,
): Promise<{ ok: true; channelId: string; expectedOrigin: string }> {
  if (!ALLOWED_ORIGINS.has(origin) || new URL(href).origin !== origin) {
    throw new Error('Page origin is not allowlisted');
  }
  const state: TabState = {
    channelId: randomChannelId(),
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
  return { ok: false, error: { code, message, userCancelled: false, retryable } };
}

async function forwardWalletCommand(
  method: BridgeRequest['method'],
  payload: unknown,
  timeoutMs: number,
): Promise<unknown> {
  const tabId = await activeTabId();
  const state = tabId === null ? null : tabStates.get(tabId);
  if (tabId === null || !state) {
    return { error: { code: 'NO_SUPPORTED_ACTIVE_TAB', retryable: false } };
  }
  const request: BridgeRequest = {
    protocol: 'desk-wallet-bridge',
    version: 1,
    channelId: state.channelId,
    requestId: crypto.randomUUID(),
    method,
    payload,
    expiresAtMs: Date.now() + timeoutMs,
  };
  const rawResponse = await chrome.tabs.sendMessage(tabId, {
    type: 'WALLET_BRIDGE_FORWARD',
    routeKey: state.routeKey,
    request,
  });
  const envelope = WalletForwardResponseSchema.parse(rawResponse);
  return BridgeResponseSchema.parse(envelope.response);
}

async function handleWalletCommand(
  method: BridgeRequest['method'],
  payload: unknown,
  timeoutMs: number,
): Promise<unknown> {
  if (method !== 'discoverWallets' && method !== 'connect') {
    return commandError(
      'REVIEW_REQUIRED',
      'Signing is only available through a locally decoded, exact transaction review.',
    );
  }
  return forwardWalletCommand(method, payload, timeoutMs);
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
      mint: context.mint,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function handleReviewedTransaction(message: ReviewedTransactionCommand): Promise<unknown> {
  const reviewed = await validateReviewedTransactionCommand(message);
  const tabId = await activeTabId();
  if (tabId !== message.tabId) {
    return commandError(
      'TAB_CHANGED',
      'The active tab changed after review. Rebuild and review the transaction.',
    );
  }
  const state = tabId === null ? null : tabStates.get(tabId);
  if (!state?.context) {
    return commandError('NO_ACTIVE_ASSET', 'The active asset context is no longer available.');
  }
  if (
    state.routeKey !== message.routeKey ||
    state.context.routeKey !== message.routeKey ||
    state.context.mint !== message.targetMint
  ) {
    return commandError(
      'ROUTE_CHANGED',
      'The active page changed after review. Rebuild and review the transaction.',
    );
  }
  if (!state.context.economicActionsEnabled) {
    return commandError(
      'ECONOMIC_ACTIONS_DISABLED',
      `Signing is disabled for this asset: ${state.context.disabledReason}.`,
    );
  }
  const ownership = await handleOwnershipCheck(message.address);
  if (!ownership.owned) {
    return commandError(
      'GET_ASSET_OWNER_MISMATCH',
      'The connected wallet is not the freshly verified owner of the active target NFT.',
    );
  }
  const configuredCluster = import.meta.env.WXT_PUBLIC_SOLANA_CLUSTER;
  if (!configuredCluster || message.chain !== `solana:${configuredCluster}`) {
    return commandError(
      'CLUSTER_CONFIG_MISMATCH',
      "The reviewed transaction does not target this extension build's Solana cluster.",
    );
  }
  if (message.review.action === 'atomic_fill') {
    const configuredProgramId = import.meta.env.WXT_PUBLIC_PROGRAM_ID;
    if (!configuredProgramId || message.review.atomicFill?.programId !== configuredProgramId) {
      return commandError(
        'PROGRAM_CONFIG_MISMATCH',
        "The reviewed fill does not target this extension build's settlement program.",
      );
    }
  }
  const response = await forwardWalletCommand(
    'signTransaction',
    reviewed.walletPayload,
    message.timeoutMs,
  );
  const envelope = BridgeResponseSchema.parse(response);
  if (!envelope.ok) return envelope;
  const result = SignTransactionResultSchema.parse(envelope.result);
  if (result.address !== message.address) {
    return commandError('WALLET_ACCOUNT_CHANGED', 'The wallet signed with a different account.');
  }
  const unsignedTransaction = base64ToBytes(message.transactionBase64);
  const signedTransaction = base64ToBytes(result.signedTransactionBase64);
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
  return envelope;
}

export default defineBackground({
  type: 'module',
  main() {
    chrome.runtime.onMessage.addListener((raw, sender, sendResponse) => {
      const parsed = RuntimeMessageSchema.safeParse(raw);
      if (!parsed.success) return undefined;
      const message = parsed.data;

      const work = async (): Promise<unknown> => {
        if (message.type === 'CONTENT_INIT') {
          if (typeof sender.tab?.id !== 'number') throw new Error('Missing sender tab');
          return initializeTab(sender.tab.id, message.origin, message.href);
        }
        if (message.type === 'PAGE_ASSET_CANDIDATE') {
          if (typeof sender.tab?.id !== 'number') throw new Error('Missing sender tab');
          return acceptCandidate(sender.tab.id, message);
        }
        if (message.type === 'PAGE_ASSET_UNRESOLVED') {
          if (typeof sender.tab?.id === 'number') {
            const state = tabStates.get(sender.tab.id);
            if (state?.channelId === message.channelId) state.context = null;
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
        if (message.type === 'WALLET_COMMAND') {
          return handleWalletCommand(message.method, message.payload, message.timeoutMs);
        }
        if (message.type === 'CHECK_ACTIVE_WALLET_OWNERSHIP') {
          return handleOwnershipCheck(message.address);
        }
        if (message.type === 'SIGN_REVIEWED_TRANSACTION') {
          return handleReviewedTransaction(message);
        }
        return { ok: false };
      };

      void work().then(sendResponse, (error: unknown) =>
        sendResponse({
          error: {
            code: 'BACKGROUND_REQUEST_FAILED',
            message: error instanceof Error ? error.message : 'Background request failed',
            retryable: false,
          },
        }),
      );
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
