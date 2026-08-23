import {
  BridgeResponseSchema,
  parseBridgeResult,
  type BridgeMethod,
  type BridgeResponse,
} from './messages';
import { WalletForwardMessageSchema, type WalletForwardMessage } from '../messaging/runtime';

type PendingRequest = {
  resolve(response: BridgeResponse): void;
  timer: ReturnType<typeof setTimeout>;
  method: BridgeMethod;
};

export class ContentWalletRelay {
  #channelId: string;
  #expectedOrigin: string;
  #routeKey: string;
  readonly #pending = new Map<string, PendingRequest>();

  constructor(input: { channelId: string; expectedOrigin: string; routeKey: string }) {
    this.#channelId = input.channelId;
    this.#expectedOrigin = input.expectedOrigin;
    this.#routeKey = input.routeKey;
  }

  start(): () => void {
    const onWindowMessage = (event: MessageEvent<unknown>) => {
      if (event.source !== window || event.origin !== this.#expectedOrigin) return;
      const parsed = BridgeResponseSchema.safeParse(event.data);
      if (!parsed.success || parsed.data.channelId !== this.#channelId) return;
      const pending = this.#pending.get(parsed.data.requestId);
      if (!pending || parsed.data.method !== pending.method) return;
      if (parsed.data.ok) {
        try {
          parseBridgeResult(pending.method, parsed.data.result);
        } catch {
          return;
        }
      }
      clearTimeout(pending.timer);
      this.#pending.delete(parsed.data.requestId);
      pending.resolve(parsed.data);
    };

    const onRuntimeMessage = (
      message: unknown,
      _sender: chrome.runtime.MessageSender,
      sendResponse: (response: unknown) => void,
    ): boolean | undefined => {
      const parsed = WalletForwardMessageSchema.safeParse(message);
      if (!parsed.success) return undefined;
      void this.forward(parsed.data).then((response) =>
        sendResponse({ type: 'WALLET_BRIDGE_RESULT', response }),
      );
      return true;
    };

    window.addEventListener('message', onWindowMessage);
    chrome.runtime.onMessage.addListener(onRuntimeMessage);
    return () => {
      window.removeEventListener('message', onWindowMessage);
      chrome.runtime.onMessage.removeListener(onRuntimeMessage);
      this.abortAll('ROUTE_CHANGED', 'The page changed before the wallet responded.');
    };
  }

  update(input: { channelId: string; expectedOrigin: string; routeKey: string }): void {
    this.abortAll('ROUTE_CHANGED', 'The page changed before the wallet responded.');
    this.#channelId = input.channelId;
    this.#expectedOrigin = input.expectedOrigin;
    this.#routeKey = input.routeKey;
  }

  async forward(message: WalletForwardMessage): Promise<BridgeResponse> {
    if (
      message.routeKey !== this.#routeKey ||
      `${location.origin}${location.pathname}${location.search}` !== this.#routeKey
    ) {
      return this.errorResponse(
        message.request.requestId,
        message.request.method,
        'ROUTE_CHANGED',
        'The active asset page changed. Reopen the review before signing.',
      );
    }
    if (message.request.channelId !== this.#channelId) {
      return this.errorResponse(
        message.request.requestId,
        message.request.method,
        'WRONG_CHANNEL',
        'The wallet bridge context is no longer current.',
      );
    }
    if (Date.now() >= message.request.expiresAtMs) {
      return this.errorResponse(
        message.request.requestId,
        message.request.method,
        'REQUEST_EXPIRED',
        'The wallet request expired before it could be sent.',
      );
    }

    return new Promise<BridgeResponse>((resolve) => {
      const timer = setTimeout(
        () => {
          this.#pending.delete(message.request.requestId);
          resolve(
            this.errorResponse(
              message.request.requestId,
              message.request.method,
              'REQUEST_TIMEOUT',
              'The wallet did not respond before the deadline.',
            ),
          );
        },
        Math.max(1, message.request.expiresAtMs - Date.now()),
      );
      this.#pending.set(message.request.requestId, {
        resolve,
        timer,
        method: message.request.method,
      });
      window.postMessage(message.request, this.#expectedOrigin);
    });
  }

  private abortAll(code: string, message: string): void {
    for (const [requestId, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.resolve(this.errorResponse(requestId, pending.method, code, message));
    }
    this.#pending.clear();
  }

  private errorResponse(
    requestId: string,
    method: BridgeMethod,
    code: string,
    message: string,
  ): BridgeResponse {
    return {
      protocol: 'desk-wallet-bridge',
      version: 1,
      channelId: this.#channelId,
      requestId,
      method,
      ok: false,
      error: { code, message, userCancelled: false },
    };
  }
}
