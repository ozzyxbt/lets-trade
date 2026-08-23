import { detectMarketplaceAsset } from '../src/adapters';
import { ContentWalletRelay } from '../src/bridge/content-relay';
import { ContentInitResponseSchema, RouteSignalSchema } from '../src/messaging/runtime';

const MATCHES = [
  'https://collectorcrypt.com/*',
  'https://www.collectorcrypt.com/*',
  'https://phygitals.com/*',
  'https://www.phygitals.com/*',
];

function currentRouteKey(): string {
  return `${location.origin}${location.pathname}${location.search}`;
}

export default defineContentScript({
  matches: MATCHES,
  runAt: 'document_start',
  main(ctx) {
    let channelId: string | null = null;
    let expectedOrigin = location.origin;
    let relay: ContentWalletRelay | null = null;
    let stopRelay: (() => void) | null = null;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let navigationEpoch = 0;

    const publishDetection = async (epoch: number): Promise<void> => {
      if (!channelId || epoch !== navigationEpoch || ctx.isInvalid) return;
      const routeKey = currentRouteKey();
      const result = await detectMarketplaceAsset(new URL(location.href), document);
      if (epoch !== navigationEpoch || routeKey !== currentRouteKey() || !channelId) return;

      if (!result || result.kind !== 'resolved') {
        await chrome.runtime.sendMessage({
          type: 'PAGE_ASSET_UNRESOLVED',
          channelId,
          routeKey,
          reasonCode: result?.reasonCode ?? 'NO_MARKETPLACE_ADAPTER',
        });
        return;
      }

      await chrome.runtime.sendMessage({
        type: 'PAGE_ASSET_CANDIDATE',
        channelId,
        routeKey,
        candidate: {
          marketplace: result.marketplace,
          canonicalUrl: result.canonicalUrl,
          mint: result.mintCandidate,
          standardHint: result.standardHint,
          confidence: result.confidence,
          evidence: result.evidence,
        },
      });
    };

    const initializeNavigation = async (): Promise<void> => {
      const epoch = ++navigationEpoch;
      const response = ContentInitResponseSchema.parse(
        await chrome.runtime.sendMessage({
          type: 'CONTENT_INIT',
          origin: location.origin,
          href: location.href,
        }),
      );
      if (epoch !== navigationEpoch || ctx.isInvalid) return;
      channelId = response.channelId;
      expectedOrigin = response.expectedOrigin;
      const routeKey = currentRouteKey();

      if (!relay) {
        relay = new ContentWalletRelay({ channelId, expectedOrigin, routeKey });
        stopRelay = relay.start();
      } else {
        relay.update({ channelId, expectedOrigin, routeKey });
      }

      await publishDetection(epoch);
    };

    const scheduleDetection = (): void => {
      if (debounceTimer) clearTimeout(debounceTimer);
      const epoch = navigationEpoch;
      debounceTimer = setTimeout(() => void publishDetection(epoch), 250);
    };

    const onRouteSignal = (event: MessageEvent<unknown>): void => {
      if (event.source !== window || event.origin !== expectedOrigin || !channelId) return;
      const parsed = RouteSignalSchema.safeParse(event.data);
      if (!parsed.success || parsed.data.channelId !== channelId) return;
      if (new URL(parsed.data.href).origin !== expectedOrigin) return;
      void initializeNavigation();
    };

    const onRecoveryMessage = (message: unknown): undefined => {
      if (
        typeof message === 'object' &&
        message !== null &&
        Reflect.get(message, 'type') === 'DESK_REINITIALIZE_CONTENT'
      ) {
        void initializeNavigation();
      }
      return undefined;
    };

    window.addEventListener('message', onRouteSignal);
    chrome.runtime.onMessage.addListener(onRecoveryMessage);
    const observer = new MutationObserver(scheduleDetection);
    const startObserver = (): void => {
      const target = document.body ?? document.documentElement;
      if (target) {
        observer.observe(target, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['href'],
        });
      }
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', startObserver, { once: true });
    } else {
      startObserver();
    }

    ctx.onInvalidated(() => {
      ++navigationEpoch;
      if (debounceTimer) clearTimeout(debounceTimer);
      observer.disconnect();
      stopRelay?.();
      window.removeEventListener('message', onRouteSignal);
      chrome.runtime.onMessage.removeListener(onRecoveryMessage);
    });

    void initializeNavigation();
  },
});
