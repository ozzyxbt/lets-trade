import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PageAssetCandidateMessage } from '../../src/messaging/runtime';

const TAB_ID = 8;
const MINT_A = '49DHPHUUkpUkUcsF7CgTTnfJjabQgGzPzZke54vXC197';
const MINT_B = '7LpmMMApfVmu75Egv7UcYteP7VJiYL3dzHNC9caWbpEK';
const ORIGIN = 'https://collectorcrypt.com';
const ROUTE = `${ORIGIN}/assets/solana/${MINT_A}`;

type MessageListener = (
  message: unknown,
  sender: chrome.runtime.MessageSender,
  respond: (response: unknown) => void,
) => unknown;

function rpcResponse(found = true): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      result: {
        value: found
          ? {
              executable: false,
              owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
              data: { parsed: { type: 'mint', info: { decimals: 0, supply: '1' } } },
            }
          : null,
      },
    }),
  );
}

describe('background marketplace context races', () => {
  let onMessage: MessageListener;
  let onUpdated: (tabId: number, change: { url?: string; status?: string }) => void;
  let onRemoved: (tabId: number) => void;
  let channelId: string;
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
  let sendToContent: ReturnType<typeof vi.fn>;

  function send(message: unknown, documentId = 'document-a'): Promise<unknown> {
    return new Promise((resolve) => {
      onMessage(message, { tab: { id: TAB_ID } as chrome.tabs.Tab, documentId }, resolve);
    });
  }

  function candidate(mint = MINT_A): PageAssetCandidateMessage {
    return {
      type: 'PAGE_ASSET_CANDIDATE',
      channelId,
      routeKey: ROUTE,
      candidate: {
        marketplace: 'collector_crypt',
        canonicalUrl: ROUTE,
        mint,
        standardHint: 'classic_nft',
        confidence: 'high',
        evidence: [{ source: 'route_mint', redactedValue: 'mint' }],
      },
    };
  }

  function holdNextRpc(): (found?: boolean) => void {
    let resolveResponse!: (response: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise((resolve) => (resolveResponse = resolve)));
    return (found = true) => resolveResponse(rpcResponse(found));
  }

  function context(): Promise<unknown> {
    return send({ type: 'GET_ACTIVE_TAB_CONTEXT' });
  }

  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('WXT_PUBLIC_SOLANA_RPC_HTTP', 'http://127.0.0.1:8899');
    vi.stubEnv('WXT_PUBLIC_TRUSTED_SIGNER_ORIGIN', '');
    fetchMock = vi.fn<typeof fetch>().mockResolvedValue(rpcResponse());
    sendToContent = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('defineBackground', (definition: unknown) => definition);
    vi.stubGlobal('chrome', {
      runtime: {
        id: 'a'.repeat(32),
        onMessage: { addListener: (listener: MessageListener) => (onMessage = listener) },
      },
      storage: { local: { get: async () => ({}), remove: async () => undefined } },
      scripting: { executeScript: async () => undefined },
      sidePanel: { setOptions: async () => undefined },
      tabs: {
        query: async () => [{ id: TAB_ID }],
        sendMessage: sendToContent,
        onUpdated: {
          addListener: (listener: typeof onUpdated) => (onUpdated = listener),
        },
        onRemoved: {
          addListener: (listener: typeof onRemoved) => (onRemoved = listener),
        },
      },
      action: { onClicked: { addListener: () => undefined } },
    });
    const { default: background } = await import('../../entrypoints/background');
    background.main();
    const initialized = (await send({ type: 'CONTENT_INIT', origin: ORIGIN, href: ROUTE })) as {
      channelId: string;
    };
    channelId = initialized.channelId;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each([
    ['navigation', () => onUpdated(TAB_ID, { url: `${ORIGIN}/marketplace/cards` })],
    ['reload', () => onUpdated(TAB_ID, { status: 'loading' })],
    ['tab removal', () => onRemoved(TAB_ID)],
  ])('does not restore a candidate after %s while RPC is pending', async (_name, invalidate) => {
    const release = holdNextRpc();
    const pending = send(candidate());
    expect(fetchMock).toHaveBeenCalledOnce();
    invalidate();
    release();
    await expect(pending).resolves.toEqual({ ok: false, reasonCode: 'STALE_TAB_CONTEXT' });
    await expect(context()).resolves.toEqual({ context: null });
  });

  it.each([
    ['unsupported navigation', { url: 'https://example.com/' }],
    ['reload', { status: 'loading' }],
  ])(
    'rejects old detection messages arriving after %s until reinitialization',
    async (_name, change) => {
      onUpdated(TAB_ID, change);
      await expect(send(candidate())).resolves.toEqual({
        ok: false,
        reasonCode: 'STALE_TAB_CONTEXT',
      });
      // An old unresolved message must not turn the invalid generation into a
      // valid numeric generation and reopen the old channel.
      await send({
        type: 'PAGE_ASSET_UNRESOLVED',
        channelId,
        routeKey: ROUTE,
        reasonCode: 'NO_MARKETPLACE_ADAPTER',
      });
      await expect(send(candidate())).resolves.toEqual({
        ok: false,
        reasonCode: 'STALE_TAB_CONTEXT',
      });
      expect(fetchMock).not.toHaveBeenCalled();
      await expect(context()).resolves.toEqual({ context: null });
      expect(sendToContent).toHaveBeenCalledWith(TAB_ID, { type: 'DESK_REINITIALIZE_CONTENT' });
      await expect(send(candidate())).resolves.toEqual({
        ok: false,
        reasonCode: 'STALE_TAB_CONTEXT',
      });
      expect(fetchMock).not.toHaveBeenCalled();

      const oldCandidate = candidate();
      const initialized = (await send(
        { type: 'CONTENT_INIT', origin: ORIGIN, href: ROUTE },
        'document-b',
      )) as { channelId: string };
      channelId = initialized.channelId;
      await expect(send(candidate(MINT_B), 'document-b')).resolves.toEqual({ ok: true });
      await expect(send(oldCandidate)).resolves.toEqual({
        ok: false,
        reasonCode: 'STALE_TAB_CONTEXT',
      });
      await send({
        type: 'PAGE_ASSET_UNRESOLVED',
        channelId: oldCandidate.channelId,
        routeKey: ROUTE,
        reasonCode: 'NO_MARKETPLACE_ADAPTER',
      });
      await expect(context()).resolves.toMatchObject({ context: { mint: MINT_B } });
    },
  );

  it('does not restore a candidate after an unresolved detection', async () => {
    const release = holdNextRpc();
    const pending = send(candidate());
    await send({
      type: 'PAGE_ASSET_UNRESOLVED',
      channelId,
      routeKey: ROUTE,
      reasonCode: 'CONFLICTING_MINTS',
    });
    release();
    await expect(pending).resolves.toEqual({ ok: false, reasonCode: 'STALE_TAB_CONTEXT' });
    await expect(context()).resolves.toEqual({ context: null });
  });

  it.each([true, false])(
    'keeps the latest successful detection when an older RPC finishes (found=%s)',
    async (found) => {
      const release = holdNextRpc();
      const pending = send(candidate());
      await expect(send(candidate(MINT_B))).resolves.toEqual({ ok: true });
      release(found);
      await expect(pending).resolves.toEqual({ ok: false, reasonCode: 'STALE_TAB_CONTEXT' });
      await expect(context()).resolves.toMatchObject({ context: { mint: MINT_B } });
    },
  );

  it('clears an old context while the latest candidate is being verified', async () => {
    await send(candidate());
    const release = holdNextRpc();
    const pending = send(candidate(MINT_B));
    await expect(context()).resolves.toEqual({ context: null });
    release();
    await expect(pending).resolves.toEqual({ ok: true });
    await expect(context()).resolves.toMatchObject({ context: { mint: MINT_B } });
  });

  it('keeps a verified mint visible while repeated page detection rechecks it', async () => {
    await send(candidate());
    const release = holdNextRpc();
    const pending = send(candidate());
    await expect(context()).resolves.toMatchObject({ context: { mint: MINT_A } });
    release(false);
    await expect(pending).resolves.toEqual({ ok: false, reasonCode: 'ACCOUNT_NOT_FOUND' });
    await expect(context()).resolves.toEqual({ context: null });
  });

  it('rejects a pending result after a new document initializes the same route', async () => {
    const release = holdNextRpc();
    const pending = send(candidate());
    const initialized = (await send(
      { type: 'CONTENT_INIT', origin: ORIGIN, href: ROUTE },
      'document-b',
    )) as { channelId: string };
    channelId = initialized.channelId;
    await send(candidate(MINT_B), 'document-b');
    release();
    await expect(pending).resolves.toEqual({ ok: false, reasonCode: 'STALE_TAB_CONTEXT' });
    await expect(context()).resolves.toMatchObject({ context: { mint: MINT_B } });
  });

  it('ignores unresolved messages for a different route or channel', async () => {
    await send(candidate());
    for (const changed of [{ routeKey: `${ORIGIN}/other` }, { channelId: 'b'.repeat(64) }]) {
      await send({
        type: 'PAGE_ASSET_UNRESOLVED',
        channelId,
        routeKey: ROUTE,
        reasonCode: 'NO_MARKETPLACE_ADAPTER',
        ...changed,
      });
      await expect(context()).resolves.toMatchObject({ context: { mint: MINT_A } });
    }
  });
});
